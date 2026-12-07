import { once } from 'node:events'
import { createServer, type AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import { runMigrations, verifyNoPendingMigrations } from '@tt/db'
import { TEST_PASSWORDS } from '@tt/db/testing'
import { startService, stopAllProcesses, type TestProcess } from '@tt/lifecycle/testing'
import { LOGISTICS_STREAM, setupNats } from '@tt/messaging'
import { startNats, streamMessages, type TestNats } from '@tt/messaging/testing'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { MIGRATIONS_DIR } from './db/migrations.js'
import { outboxRows, startTestDatabase, type TestDatabase } from './test-support.js'

const PACKAGE_DIR = fileURLToPath(new URL('..', import.meta.url))
const SERVICE_PASSWORD = TEST_PASSWORDS.shipment_service

let db: TestDatabase
let nats: TestNats

beforeAll(async () => {
  ;[db, nats] = await Promise.all([startTestDatabase(), startNats({ restartable: true })])
})

afterAll(async () => {
  await Promise.all([db?.stop(), nats?.stop()])
})

beforeEach(async () => {
  await db.owner.query('DELETE FROM outbox')
  await db.owner.query('DELETE FROM shipments')
  // A server without the stream, as before `pnpm nats:setup`.
  await nats.jsm.streams.delete(LOGISTICS_STREAM.name).catch(() => {})
})

// Every started service ends here, also when its test failed or timed out:
// SIGTERM, then SIGKILL; before the containers are stopped in afterAll.
afterEach(async () => {
  await stopAllProcesses()
})

/** Starts main.ts like `pnpm start` (without .env) and expects it to exit with an error. */
async function startServiceExpectingFailure(env: Record<string, string>) {
  const service = startService({ cwd: PACKAGE_DIR, env })
  const { code } = await service.exited
  if (code === 0) throw new Error('main.ts exited successfully')
  return { code, output: service.output() }
}

async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  server.close()
  await once(server, 'close')
  return port
}

/** Starts main.ts and waits until it answers HTTP (live), whatever NATS does. */
async function startLiveService(natsUrl: string): Promise<TestProcess & { url: string }> {
  const port = await freePort()
  const service = startService({
    cwd: PACKAGE_DIR,
    env: { SHIPMENT_DATABASE_URL: db.serviceUrl, NATS_URL: natsUrl, SHIPMENT_PORT: String(port) },
  })
  const url = `http://127.0.0.1:${port}`
  await vi.waitFor(async () => expect((await fetch(`${url}/health/live`)).status).toBe(200), {
    timeout: 15_000,
    interval: 100,
  })
  return { ...service, url }
}

function register(url: string) {
  return fetch(`${url}/shipments`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      orderReference: `ESHOP-${Date.now()}`,
      originFacilityId: 'PRG-HUB-01',
      destination: 'Brno',
      recipientId: 'cust-88231',
      expectedDeliveryAt: '2026-11-11T16:00:00Z',
    }),
  })
}

describe('startup without NATS', () => {
  it('a. starts while NATS is down, accepts a registration, and publishes it once NATS is back', async () => {
    await setupNats(nats.jsm)
    await nats.stopServer()
    let service: TestProcess & { url: string }
    let shipmentId: string
    try {
      service = await startLiveService(nats.url)

      const ready = await fetch(`${service.url}/health/ready`)
      expect(ready.status).toBe(200)
      expect(await ready.json()).toEqual({ status: 'ready', checks: { database: 'ok', nats: 'failed' } })
      const registered = await register(service.url)
      expect(registered.status).toBe(201)
      shipmentId = (await registered.json()).shipmentId
      await vi.waitFor(() => expect(service.output()).toContain('"msg":"waiting for NATS"'))
      expect((await outboxRows(db.owner)).map((row) => row.published_at)).toEqual([null])
    } finally {
      await nats.startServer()
    }

    await vi.waitFor(() => expect(service.output()).toContain('NATS connected and verified'), { timeout: 15_000 })
    await vi.waitFor(async () => expect((await outboxRows(db.owner))[0]?.published_at).not.toBeNull(), {
      timeout: 10_000,
    })
    const messages = await streamMessages(nats.jsm)
    expect(messages.map((m) => [m.subject, m.event.shipmentId])).toEqual([
      ['logistics.shipment.registered.v1', shipmentId],
    ])
    expect(await (await fetch(`${service.url}/health/ready`)).json()).toMatchObject({ checks: { nats: 'ok' } })
    expect(service.output()).not.toContain(SERVICE_PASSWORD)
  }, 60_000)

  it('b. fails fast when NATS works but the stream is missing', async () => {
    const { code, output } = await startServiceExpectingFailure({
      SHIPMENT_DATABASE_URL: db.serviceUrl,
      NATS_URL: nats.url,
      SHIPMENT_PORT: String(await freePort()),
    })

    expect(code).toBe(1)
    expect(output).toContain('Stream LOGISTICS_EVENTS not found. Run `pnpm nats:setup` first.')
    expect(output).toContain('cleanup after a failed start complete')
    expect(output).not.toContain(SERVICE_PASSWORD)
  })

  it('e. exits with 0 within the deadline on SIGTERM while it waits for NATS', async () => {
    const service = await startLiveService('nats://127.0.0.1:1')
    await vi.waitFor(() => expect(service.output()).toContain('waiting for NATS'))

    const started = Date.now()
    service.child.kill('SIGTERM')

    expect(await service.exited).toEqual({ code: 0, signal: null })
    expect(Date.now() - started).toBeLessThan(8_000)
    expect(service.output()).toContain('shutdown complete')
  })
})

describe('startup', () => {
  it('passes the migration check when every migration has run', async () => {
    await expect(verifyNoPendingMigrations(db.pool, MIGRATIONS_DIR)).resolves.toBeUndefined()
  })

  it('fails fast when a migration is pending, without logging the connection string', async () => {
    await runMigrations({ databaseUrl: db.ownerUrl, dir: MIGRATIONS_DIR, direction: 'down', log: () => {} })
    try {
      await expect(verifyNoPendingMigrations(db.pool, MIGRATIONS_DIR)).rejects.toThrow(
        'Pending migrations: 1794343443863_create-outbox. Run pnpm db:migrate first.',
      )

      const { code, output } = await startServiceExpectingFailure({
        SHIPMENT_DATABASE_URL: db.serviceUrl,
        // Never reached: the migration check comes first.
        NATS_URL: 'nats://127.0.0.1:1',
      })

      expect(code).toBe(1)
      expect(output).toContain('Run pnpm db:migrate first.')
      expect(output).not.toContain(SERVICE_PASSWORD)
    } finally {
      await runMigrations({ databaseUrl: db.ownerUrl, dir: MIGRATIONS_DIR, direction: 'up', log: () => {} })
    }
  })

  it('fails fast with a clear message when SHIPMENT_DATABASE_URL is missing', async () => {
    const { code, output } = await startServiceExpectingFailure({})

    expect(code).toBe(1)
    expect(output).toContain('SHIPMENT_DATABASE_URL is not set')
  })
})
