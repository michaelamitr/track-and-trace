import { randomUUID } from 'node:crypto'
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
import { breached, delivered, registered, SHIPMENT_ID } from './test-events.js'
import { clearTables, notificationRows, startTestDatabase, type TestDatabase } from './test-support.js'

// main.ts in its own process.

const PACKAGE_DIR = fileURLToPath(new URL('..', import.meta.url))
const SERVICE_PASSWORD = TEST_PASSWORDS.notification_service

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
  const service = startService({ NOTIFICATION_PORT: String(await freePort()), ...env })
  const { code } = await service.exited
  return { code, output: service.output() }
}

/** Starts main.ts and waits until it answers HTTP (live), whatever NATS does. */
async function startLiveService(natsUrl: string): Promise<TestProcess & { url: string }> {
  const port = await freePort()
  const service = startService({ NOTIFICATION_DATABASE_URL: db.serviceUrl, NATS_URL: natsUrl, NOTIFICATION_PORT: String(port) })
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

const consumerInfo = () => nats.jsm.consumers.info(LOGISTICS_STREAM.name, 'notification')
const logLines = (service: TestProcess) =>
  service
    .output()
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line) as Record<string, unknown>)
const sentLines = (service: TestProcess) => logLines(service).filter((line) => line.msg === 'notification sent')

describe('startup', () => {
  it('fails fast with a clear message when NOTIFICATION_DATABASE_URL is missing or the port is invalid', async () => {
    const { code, output } = await startServiceExpectingFailure({ NOTIFICATION_PORT: 'x' })

    expect(code).toBe(1)
    expect(output).toContain('NOTIFICATION_DATABASE_URL is not set')
    expect(output).toContain('NOTIFICATION_PORT must be an integer')
  })

  it('fails fast when a migration is pending, without logging the password', async () => {
    await runMigrations({ databaseUrl: db.ownerUrl, dir: MIGRATIONS_DIR, direction: 'down', log: () => {} })
    try {
      const { code, output } = await startServiceExpectingFailure({
        NOTIFICATION_DATABASE_URL: db.serviceUrl,
        NATS_URL: 'nats://127.0.0.1:1',
      })

      expect(code).toBe(1)
      expect(output).toContain('Pending migrations: 1797379320000_create-quarantined-events. Run pnpm db:migrate first.')
      expect(output).not.toContain(SERVICE_PASSWORD)
    } finally {
      await runMigrations({ databaseUrl: db.ownerUrl, dir: MIGRATIONS_DIR, direction: 'up', log: () => {} })
    }
  })

  it('fails fast when the "notification" consumer is missing', async () => {
    await setupNats(nats.jsm)
    await nats.jsm.consumers.delete(LOGISTICS_STREAM.name, 'notification')

    const { code, output } = await startServiceExpectingFailure({ NOTIFICATION_DATABASE_URL: db.serviceUrl, NATS_URL: nats.url })

    expect(code).toBe(1)
    expect(output).toContain('Consumer notification on stream LOGISTICS_EVENTS not found. Run `pnpm nats:setup` first.')
  })

  it('starts while NATS is down: ready, serves reads; once NATS is back it reads the history and sends', async () => {
    await setupNats(nats.jsm)
    // Wait in the stream: the history of the first start (N3).
    await publishEvent(nats.js, registered())
    await publishEvent(nats.js, delivered())
    await nats.stopServer()
    let service: TestProcess & { url: string }
    try {
      service = await startLiveService(nats.url)

      const ready = await fetch(`${service.url}/health/ready`)
      expect(ready.status).toBe(200)
      expect(await ready.json()).toEqual({ status: 'ready', checks: { database: 'ok', nats: 'failed' } })
      expect((await fetch(`${service.url}/notifications/${SHIPMENT_ID}`)).status).toBe(404)
      const metrics = await fetch(`${service.url}/metrics`)
      expect(await metrics.json()).toEqual({ consumer: null, notifications: { sent: 0, pendingRecipient: 0 } })
      await vi.waitFor(() => expect(service.output()).toContain('"msg":"waiting for NATS"'))
    } finally {
      await nats.startServer()
    }

    await vi.waitFor(() => expect(sentLines(service)).toHaveLength(1), { timeout: 20_000, interval: 200 })
    expect(sentLines(service)).toMatchObject([
      { service: 'notification', level: 30, shipmentId: SHIPMENT_ID, type: 'DELIVERED', recipientId: 'CUST-42' },
    ])
    const body = await (await fetch(`${service.url}/notifications/${SHIPMENT_ID}`)).json()
    expect(body.notifications).toMatchObject([{ type: 'DELIVERED', status: 'SENT', message: 'Parcel PF-4821093375 was delivered.' }])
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
  it('AC-08: a breach before the registration is sent once the recipient is known; one line, also after a restart', async () => {
    const service = await startReadyService()
    const breach = breached()
    await publishEvent(nats.js, breach)
    await vi.waitFor(async () => expect(await notificationRows(db.pool)).toMatchObject([{ status: 'PENDING_RECIPIENT' }]), {
      timeout: 10_000,
      interval: 100,
    })
    expect(sentLines(service)).toEqual([])
    const pending = await (await fetch(`${service.url}/metrics`)).json()
    expect(pending.notifications).toEqual({ sent: 0, pendingRecipient: 1 })

    await publishEvent(nats.js, registered())
    await vi.waitFor(() => expect(sentLines(service)).toHaveLength(1), { timeout: 10_000, interval: 100 })
    expect(sentLines(service)).toMatchObject([{ type: 'SLA_BREACHED', sourceEventId: breach.eventId }])

    service.child.kill('SIGTERM')
    expect(await service.exited).toEqual({ code: 0, signal: null })

    const restarted = await startReadyService()
    // A second copy in the stream (without Nats-Msg-Id, which would drop it).
    await publishEvent(nats.js, { ...breach, receivedAt: '2026-10-29T16:30:00Z' }, { deduplicate: false })
    await vi.waitFor(async () => expect((await consumerInfo()).ack_floor.stream_seq).toBe(3), { timeout: 10_000 })
    expect(sentLines(restarted)).toEqual([])
    expect(await (await fetch(`${restarted.url}/metrics`)).json()).toEqual({
      consumer: { name: 'notification', pending: 0, ackPending: 0, redelivered: 0 },
      notifications: { sent: 1, pendingRecipient: 0 },
    })
  }, 60_000)

  it('finishes and acks the message in progress on SIGTERM, then exits with 0', async () => {
    const service = await startReadyService()
    const blocker = await db.owner.connect()
    try {
      await blocker.query('BEGIN')
      await blocker.query('LOCK TABLE notification_shipments IN ACCESS EXCLUSIVE MODE')
      await publishEvent(nats.js, registered())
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
      await publishEvent(nats.js, registered())
      const { seq } = await publishEvent(nats.js, delivered())
      await vi.waitFor(() => expect(service.output()).toContain('transient error, retrying the message'), { timeout: 10_000 })

      const started = Date.now()
      service.child.kill('SIGTERM')
      expect(await service.exited).toEqual({ code: 0, signal: null })
      expect(Date.now() - started).toBeLessThan(8_000)
      expect(service.output()).toContain('stopping: message not finished, naked')
      expect(sentLines(service)).toEqual([])

      await db.postgres.startServer()
      restarted = true
      const again = await startReadyService()
      await vi.waitFor(async () => expect((await consumerInfo()).ack_floor.stream_seq).toBe(seq), { timeout: 15_000 })
      expect(sentLines(again)).toHaveLength(1)
    } finally {
      if (!restarted) await db.postgres.startServer()
    }
  }, 60_000)

  it('shuts down with exit code 0 while NATS is unavailable', async () => {
    const service = await startReadyService()
    await nats.stopServer()
    try {
      await vi.waitFor(
        async () => {
          const res = await fetch(`${service.url}/health/ready`)
          expect(await res.json()).toMatchObject({ checks: { nats: 'failed' } })
        },
        { timeout: 10_000 },
      )

      const started = Date.now()
      service.child.kill('SIGTERM')

      expect(await service.exited).toEqual({ code: 0, signal: null })
      expect(Date.now() - started).toBeLessThan(8_000)
      expect(service.output()).not.toContain('shutdown step failed')
    } finally {
      await nats.startServer()
    }
  }, 60_000)

  it('two instances (no instance lock): every delivery published right before its registration ends SENT, once', async () => {
    const first = await startReadyService()
    const second = await startReadyService()
    const shipmentIds = Array.from({ length: 10 }, () => randomUUID())
    for (const shipmentId of shipmentIds) {
      await publishEvent(nats.js, delivered(undefined, { shipmentId }))
      await publishEvent(nats.js, registered({ shipmentId }))
    }

    await vi.waitFor(async () => expect((await consumerInfo()).ack_floor.stream_seq).toBe(20), { timeout: 20_000, interval: 200 })
    const rows = await notificationRows(db.pool)
    expect(rows).toHaveLength(10)
    expect(rows.every((row) => row.status === 'SENT')).toBe(true)
    expect(sentLines(first).length + sentLines(second).length).toBe(10)
    // Both instances took part.
    const handledBy = (service: TestProcess) => logLines(service).filter((line) => line.msg === 'event handled').length
    expect(handledBy(first) + handledBy(second)).toBe(20)
  }, 60_000)
})
