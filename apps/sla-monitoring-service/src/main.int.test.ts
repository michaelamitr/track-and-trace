import { once } from 'node:events'
import { createServer, type AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import { runMigrations } from '@tt/db'
import { TEST_PASSWORDS } from '@tt/db/testing'
import { startService as spawnService, stopAllProcesses, type TestProcess } from '@tt/lifecycle/testing'
import { LOGISTICS_STREAM, publishEvent, setupNats } from '@tt/messaging'
import { startNats, type TestNats } from '@tt/messaging/testing'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { MIGRATIONS_DIR } from './db/migrations.js'
import { delivered, registered, SHIPMENT_ID } from './test-events.js'
import { breachedMessages, clearTables, incidentRows, startTestDatabase, type TestDatabase } from './test-support.js'

// main.ts in its own process. The deadlines in this file are long past, so
// nothing waits for a deadline; only for the check interval (PT1S).

const PACKAGE_DIR = fileURLToPath(new URL('..', import.meta.url))
const SERVICE_PASSWORD = TEST_PASSWORDS.sla_service
const EXPECTED = '2026-10-29T16:00:00Z'

let db: TestDatabase
let nats: TestNats

beforeAll(async () => {
  ;[db, nats] = await Promise.all([startTestDatabase({ restartable: true }), startNats({ restartable: true })])
})

afterAll(async () => {
  await Promise.all([db?.stop(), nats?.stop()])
})

beforeEach(async () => {
  await clearTables(db.owner)
  await nats.jsm.streams.delete(LOGISTICS_STREAM.name).catch(() => {})
})

afterEach(async () => {
  await stopAllProcesses()
})

async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  server.close()
  await once(server, 'close')
  return port
}

function startService(env: Record<string, string>): TestProcess {
  return spawnService({ cwd: PACKAGE_DIR, env })
}

async function startServiceExpectingFailure(env: Record<string, string>) {
  const service = startService({ SLA_MONITORING_PORT: String(await freePort()), ...env })
  const { code } = await service.exited
  return { code, output: service.output() }
}

/** Starts main.ts and waits until it answers HTTP (live), whatever NATS does. */
async function startLiveService(natsUrl: string): Promise<TestProcess & { url: string }> {
  const port = await freePort()
  const service = startService({
    SLA_DATABASE_URL: db.serviceUrl,
    NATS_URL: natsUrl,
    SLA_MONITORING_PORT: String(port),
    SLA_GRACE_PERIOD: 'PT0S',
    SLA_CHECK_INTERVAL: 'PT1S',
  })
  const url = `http://127.0.0.1:${port}`
  await vi.waitFor(async () => expect((await fetch(`${url}/health/live`)).status).toBe(200), { timeout: 15_000, interval: 100 })
  return { ...service, url }
}

async function startReadyService() {
  await setupNats(nats.jsm)
  const service = await startLiveService(nats.url)
  await vi.waitFor(() => expect(service.output()).toContain('NATS connected and verified'), { timeout: 15_000 })
  return service
}

const consumerInfo = () => nats.jsm.consumers.info(LOGISTICS_STREAM.name, 'sla-monitoring')

describe('startup', () => {
  it('fails fast with a clear message when SLA_DATABASE_URL is missing or a duration is invalid', async () => {
    const { code, output } = await startServiceExpectingFailure({ SLA_GRACE_PERIOD: 'P1D' })

    expect(code).toBe(1)
    expect(output).toContain('SLA_DATABASE_URL is not set')
    expect(output).toContain('SLA_GRACE_PERIOD must be an ISO 8601 duration')
  })

  it('fails fast when a migration is pending, without logging the password', async () => {
    await runMigrations({ databaseUrl: db.ownerUrl, dir: MIGRATIONS_DIR, direction: 'down', log: () => {} })
    try {
      const { code, output } = await startServiceExpectingFailure({ SLA_DATABASE_URL: db.serviceUrl, NATS_URL: 'nats://127.0.0.1:1' })

      expect(code).toBe(1)
      expect(output).toContain('Pending migrations: 1797292980000_create-outbox. Run pnpm db:migrate first.')
      expect(output).not.toContain(SERVICE_PASSWORD)
    } finally {
      await runMigrations({ databaseUrl: db.ownerUrl, dir: MIGRATIONS_DIR, direction: 'up', log: () => {} })
    }
  })

  it('fails fast when the "sla-monitoring" consumer is missing', async () => {
    await setupNats(nats.jsm)
    await nats.jsm.consumers.delete(LOGISTICS_STREAM.name, 'sla-monitoring')

    const { code, output } = await startServiceExpectingFailure({ SLA_DATABASE_URL: db.serviceUrl, NATS_URL: nats.url })

    expect(code).toBe(1)
    expect(output).toContain('Consumer sla-monitoring on stream LOGISTICS_EVENTS not found. Run `pnpm nats:setup` first.')
  })

  it('starts while NATS is down: ready, serves reads, opens no incident; once NATS is back it consumes and reports', async () => {
    await setupNats(nats.jsm)
    // Waits in the stream: its deadline has long passed.
    await publishEvent(nats.js, registered(EXPECTED))
    await nats.stopServer()
    let service: TestProcess & { url: string }
    try {
      service = await startLiveService(nats.url)

      const ready = await fetch(`${service.url}/health/ready`)
      expect(ready.status).toBe(200)
      expect(await ready.json()).toEqual({ status: 'ready', checks: { database: 'ok', nats: 'failed' } })
      expect((await fetch(`${service.url}/sla/${SHIPMENT_ID}`)).status).toBe(404)
      const metrics = await fetch(`${service.url}/metrics`)
      expect(await metrics.json()).toEqual({ consumer: null, incidents: { open: 0, resolved: 0 } })
      await vi.waitFor(() => expect(service.output()).toContain('"msg":"waiting for NATS"'))
      expect(await incidentRows(db.pool)).toEqual([])
    } finally {
      await nats.startServer()
    }

    await vi.waitFor(() => expect(service.output()).toContain('NATS connected and verified'), { timeout: 15_000 })
    await vi.waitFor(async () => expect(await breachedMessages(nats)).toHaveLength(1), { timeout: 15_000, interval: 200 })
    expect((await (await fetch(`${service.url}/sla/${SHIPMENT_ID}`)).json()).status).toBe('BREACHED')
    expect(service.output()).not.toContain(SERVICE_PASSWORD)
  }, 60_000)

  it('exits with 0 within the deadline on SIGTERM while it waits for NATS', async () => {
    const service = await startLiveService('nats://127.0.0.1:1')
    await vi.waitFor(() => expect(service.output()).toContain('waiting for NATS'))

    const started = Date.now()
    service.child.kill('SIGTERM')

    expect(await service.exited).toEqual({ code: 0, signal: null })
    expect(Date.now() - started).toBeLessThan(8_000)
    expect(service.output()).toContain('shutdown complete')
  })
})

describe('running service', () => {
  it('AC-08: one incident and one sla.breached (msgID = eventId), also after a restart; on time stays MET (AC-09)', async () => {
    const service = await startReadyService()
    const onTime = registered(EXPECTED, { shipmentId: '11111111-1111-4111-8111-111111111111' })
    await publishEvent(nats.js, onTime)
    await publishEvent(nats.js, delivered(EXPECTED, { shipmentId: onTime.shipmentId }))
    await publishEvent(nats.js, registered(EXPECTED))

    await vi.waitFor(async () => expect(await breachedMessages(nats)).toHaveLength(1), { timeout: 15_000, interval: 200 })
    const [message] = await breachedMessages(nats)
    expect(message!.msgId).toBe(message!.event.eventId)
    expect(message!.event).toMatchObject({ shipmentId: SHIPMENT_ID, producer: 'sla-monitoring', data: { reason: 'NOT_DELIVERED_IN_TIME' } })
    const lines = service.output().split('\n').filter((line) => line.startsWith('{')).map((line) => JSON.parse(line))
    expect(lines.filter((line) => line.msg === 'SLA incident opened')).toMatchObject([
      { service: 'sla-monitoring', shipmentId: SHIPMENT_ID, reason: 'NOT_DELIVERED_IN_TIME' },
    ])

    service.child.kill('SIGTERM')
    expect(await service.exited).toEqual({ code: 0, signal: null })

    const restarted = await startReadyService()
    // A few rounds (PT1S) of the restarted service.
    await new Promise((resolve) => setTimeout(resolve, 3_000))
    expect(await breachedMessages(nats)).toHaveLength(1)
    expect(await incidentRows(db.pool)).toHaveLength(1)
    expect((await (await fetch(`${restarted.url}/sla/${onTime.shipmentId}`)).json())).toMatchObject({ status: 'MET', incident: null })
    expect((await (await fetch(`${restarted.url}/metrics`)).json())).toEqual({
      consumer: { name: 'sla-monitoring', pending: 0, ackPending: 0, redelivered: 0 },
      incidents: { open: 1, resolved: 0 },
    })
    expect(restarted.output()).not.toContain(SERVICE_PASSWORD)
  }, 60_000)

  it('finishes and acks the message in progress on SIGTERM, then exits with 0', async () => {
    const service = await startReadyService()
    const blocker = await db.owner.connect()
    try {
      await blocker.query('BEGIN')
      await blocker.query('LOCK TABLE sla_shipments IN ACCESS EXCLUSIVE MODE')
      await publishEvent(nats.js, registered(EXPECTED))
      await vi.waitFor(async () => expect((await consumerInfo()).num_ack_pending).toBe(1), { timeout: 10_000 })

      service.child.kill('SIGTERM')
      await vi.waitFor(() => expect(service.output()).toContain('shutting down'))
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(service.child.exitCode).toBeNull()

      await blocker.query('COMMIT')
    } finally {
      blocker.release()
    }

    expect(await service.exited).toEqual({ code: 0, signal: null })
    const info = await consumerInfo()
    expect(info.num_ack_pending).toBe(0)
    expect(info.ack_floor.stream_seq).toBe(1)
  })

  it('ends within 8 s on SIGTERM while a message waits for the database; it is processed after the restart', async () => {
    const service = await startReadyService()
    await db.postgres.stopServer()
    let restarted = false
    try {
      const { seq } = await publishEvent(nats.js, registered(EXPECTED))
      await vi.waitFor(() => expect(service.output()).toContain('transient error, retrying the message'), { timeout: 10_000 })

      const started = Date.now()
      service.child.kill('SIGTERM')
      expect(await service.exited).toEqual({ code: 0, signal: null })
      expect(Date.now() - started).toBeLessThan(8_000)
      expect(service.output()).toContain('stopping: message not finished, naked')

      await db.postgres.startServer()
      restarted = true
      await startReadyService()
      await vi.waitFor(async () => expect((await consumerInfo()).ack_floor.stream_seq).toBe(seq), { timeout: 10_000 })
      await vi.waitFor(async () => expect(await breachedMessages(nats)).toHaveLength(1), { timeout: 15_000, interval: 200 })
    } finally {
      if (!restarted) await db.postgres.startServer()
    }
  }, 60_000)

  it('shuts down with exit code 0 while NATS is unavailable', async () => {
    const service = await startReadyService()
    await nats.stopServer()
    try {
      await vi.waitFor(async () => {
        const res = await fetch(`${service.url}/health/ready`)
        expect(await res.json()).toMatchObject({ checks: { nats: 'failed' } })
      }, { timeout: 10_000 })

      const started = Date.now()
      service.child.kill('SIGTERM')

      expect(await service.exited).toEqual({ code: 0, signal: null })
      expect(Date.now() - started).toBeLessThan(8_000)
      expect(service.output()).not.toContain('shutdown step failed')
    } finally {
      await nats.startServer()
    }
  }, 60_000)

  it('two instances on the same database open one incident and publish one sla.breached (no instance lock)', async () => {
    await startReadyService()
    await startReadyService()
    for (let i = 0; i < 5; i++) await publishEvent(nats.js, registered(EXPECTED, { shipmentId: crypto.randomUUID() }))

    await vi.waitFor(async () => expect(await incidentRows(db.pool)).toHaveLength(5), { timeout: 15_000, interval: 200 })
    await new Promise((resolve) => setTimeout(resolve, 2_500))
    expect(await incidentRows(db.pool)).toHaveLength(5)
    expect(await breachedMessages(nats)).toHaveLength(5)
  }, 60_000)
})
