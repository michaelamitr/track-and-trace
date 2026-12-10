import { once } from 'node:events'
import { createServer, type AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import { jetstream } from '@nats-io/jetstream'
import { SUBJECTS } from '@tt/contracts'
import { runMigrations, verifyNoPendingMigrations } from '@tt/db'
import { TEST_PASSWORDS } from '@tt/db/testing'
import { startService as spawnService, stopAllProcesses, type TestProcess } from '@tt/lifecycle/testing'
import { LOGISTICS_STREAM, publishEvent, setupNats } from '@tt/messaging'
import { startNats, type TestNats } from '@tt/messaging/testing'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import pg from 'pg'
import { startTrackingConsumer } from './consumer.js'
import { MIGRATIONS_DIR } from './db/migrations.js'
import { findRebuildMarker, insertRebuildMarker } from './db/rebuild-state.js'
import { INSTANCE_LOCK_KEY, tryInstanceLock } from './instance-lock.js'
import { parcel, registered, SHIPMENT_ID } from './test-events.js'
import {
  clearTables,
  memoryLog,
  publish,
  quarantinedEvents,
  readModel,
  receivedMessages,
  startTestDatabase,
  TEST_TIMING,
  waitUntilAcked,
  type TestDatabase,
} from './test-support.js'

const PACKAGE_DIR = fileURLToPath(new URL('..', import.meta.url))
const SERVICE_PASSWORD = TEST_PASSWORDS.tracking_service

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

// Every started service ends here, also when its test failed or timed out:
// SIGTERM, then SIGKILL; before the containers are stopped in afterAll.
afterEach(async () => {
  await stopAllProcesses()
})

/** Runs main.ts in its own process with only the given variables (no .env). */
function startService(env: Record<string, string>): TestProcess {
  return spawnService({ cwd: PACKAGE_DIR, env })
}

/** On a free port: HTTP listens before the NATS checks, and 3003 may be taken by a running service. */
async function startServiceExpectingFailure(env: Record<string, string>) {
  const service = startService({ TRACKING_PORT: String(await freePort()), ...env })
  const { code } = await service.exited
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
    TRACKING_DATABASE_URL: db.serviceUrl,
    NATS_URL: natsUrl,
    TRACKING_PORT: String(port),
  })
  const url = `http://127.0.0.1:${port}`
  await vi.waitFor(async () => expect((await fetch(`${url}/health/live`)).status).toBe(200), {
    timeout: 15_000,
    interval: 100,
  })
  return { ...service, url }
}

/** A running service that answers HTTP requests and consumes (HTTP starts before NATS is verified). */
async function startReadyService() {
  await setupNats(nats.jsm)
  const service = await startLiveService(nats.url)
  await vi.waitFor(() => expect(service.output()).toContain('NATS connected and verified'), { timeout: 15_000 })
  return service
}

const quarantined = () => quarantinedEvents(db.pool)
const consumerInfo = () => nats.jsm.consumers.info(LOGISTICS_STREAM.name, 'tracking')

describe('startup', () => {
  it('passes the migration check when every migration has run', async () => {
    await expect(verifyNoPendingMigrations(db.pool, MIGRATIONS_DIR)).resolves.toBeUndefined()
  })

  it('fails fast when a migration is pending, without logging the connection string', async () => {
    await runMigrations({ databaseUrl: db.ownerUrl, dir: MIGRATIONS_DIR, direction: 'down', log: () => {} })
    try {
      const { code, output } = await startServiceExpectingFailure({
        TRACKING_DATABASE_URL: db.serviceUrl,
        // Never reached: the migration check comes first.
        NATS_URL: 'nats://127.0.0.1:1',
      })

      expect(code).toBe(1)
      expect(output).toContain(
        'Pending migrations: 1796774400000_create-rebuild-state. Run pnpm db:migrate first.',
      )
      expect(output).not.toContain(SERVICE_PASSWORD)
    } finally {
      await runMigrations({ databaseUrl: db.ownerUrl, dir: MIGRATIONS_DIR, direction: 'up', log: () => {} })
    }
  })

  it('a. starts while NATS is down: serves reads, is ready; once NATS is back it consumes', async () => {
    await setupNats(nats.jsm)
    await nats.stopServer()
    let service: TestProcess & { url: string }
    try {
      service = await startLiveService(nats.url)

      const ready = await fetch(`${service.url}/health/ready`)
      expect(ready.status).toBe(200)
      expect(await ready.json()).toEqual({ status: 'ready', checks: { database: 'ok', nats: 'failed' } })
      expect((await fetch(`${service.url}/tracking/${SHIPMENT_ID}`)).status).toBe(404)
      await vi.waitFor(() => expect(service.output()).toContain('"msg":"waiting for NATS"'))
      expect(service.child.exitCode).toBeNull()
    } finally {
      await nats.startServer()
    }

    await vi.waitFor(() => expect(service.output()).toContain('NATS connected and verified'), { timeout: 15_000 })
    const { seq } = await publishEvent(nats.js, registered('2026-10-28T08:00:00Z'))
    await vi.waitFor(async () => expect((await consumerInfo()).ack_floor.stream_seq).toBe(seq), { timeout: 10_000 })
    expect(await (await fetch(`${service.url}/tracking/${SHIPMENT_ID}`)).json()).toMatchObject({ status: 'REGISTERED' })
    expect(service.output()).not.toContain(SERVICE_PASSWORD)
  }, 60_000)

  it('e. exits with 0 within the deadline on SIGTERM while it waits for NATS', async () => {
    const service = await startLiveService('nats://127.0.0.1:1')
    await vi.waitFor(() => expect(service.output()).toContain('waiting for NATS'))

    const started = Date.now()
    service.child.kill('SIGTERM')

    expect(await service.exited).toEqual({ code: 0, signal: null })
    expect(Date.now() - started).toBeLessThan(8_000)
    expect(service.output()).toContain('shutdown complete')
  })

  it('fails fast when the stream is missing', async () => {
    const { code, output } = await startServiceExpectingFailure({
      TRACKING_DATABASE_URL: db.serviceUrl,
      NATS_URL: nats.url,
    })

    expect(code).toBe(1)
    expect(output).toContain('Stream LOGISTICS_EVENTS not found. Run `pnpm nats:setup` first.')
  })

  it('fails fast when the "tracking" consumer is missing', async () => {
    await setupNats(nats.jsm)
    await nats.jsm.consumers.delete(LOGISTICS_STREAM.name, 'tracking')

    const { code, output } = await startServiceExpectingFailure({
      TRACKING_DATABASE_URL: db.serviceUrl,
      NATS_URL: nats.url,
    })

    expect(code).toBe(1)
    expect(output).toContain('Consumer tracking on stream LOGISTICS_EVENTS not found. Run `pnpm nats:setup` first.')
  })

  it('g. fails fast when the "tracking" consumer has the config of an older setup', async () => {
    await setupNats(nats.jsm)
    await nats.jsm.consumers.update(LOGISTICS_STREAM.name, 'tracking', { max_deliver: 5 })

    const started = Date.now()
    const { code, output } = await startServiceExpectingFailure({
      TRACKING_DATABASE_URL: db.serviceUrl,
      NATS_URL: nats.url,
    })

    // NATS and the pool were open: they are closed under the shutdown deadline, then the exit code is 1.
    expect(code).toBe(1)
    expect(Date.now() - started).toBeLessThan(8_000 + 5_000)
    expect(output).toContain('cleanup after a failed start complete')
    expect(output).toContain(
      'Consumer tracking on stream LOGISTICS_EVENTS has an outdated config (max_deliver is 5, expected -1). ' +
        'Run `pnpm nats:setup` first.',
    )
  })

  it('fails fast with a clear message when TRACKING_DATABASE_URL is missing', async () => {
    const { code, output } = await startServiceExpectingFailure({})

    expect(code).toBe(1)
    expect(output).toContain('TRACKING_DATABASE_URL is not set')
  })
})

describe('running service', () => {
  it('is ready, processes an event, serves it over HTTP, logs it as service "tracking" and exits with 0 on SIGTERM', async () => {
    const service = await startReadyService()
    const ready = await fetch(`${service.url}/health/ready`)
    expect(ready.status).toBe(200)
    expect(await ready.json()).toEqual({ status: 'ready', checks: { database: 'ok', nats: 'ok' } })

    const event = registered('2026-10-28T08:00:00Z')
    const { seq } = await publishEvent(nats.js, event)
    await vi.waitFor(async () => expect((await consumerInfo()).ack_floor.stream_seq).toBe(seq), { timeout: 10_000 })

    expect((await readModel(db.pool, SHIPMENT_ID))?.state.status).toBe('REGISTERED')
    const bodies = { '': { status: 'REGISTERED' }, '/history': { events: [{ eventId: event.eventId }] }, '/anomalies': { conflicts: [] } }
    for (const [suffix, body] of Object.entries(bodies)) {
      const res = await fetch(`${service.url}/tracking/${SHIPMENT_ID}${suffix}`)
      expect(res.status).toBe(200)
      expect(await res.json()).toMatchObject({ shipmentId: SHIPMENT_ID, ...body })
    }
    const lines = service.output().split('\n').filter((line) => line.startsWith('{')).map((line) => JSON.parse(line))
    expect(lines.filter((line) => line.result)).toMatchObject([
      { service: 'tracking', eventId: event.eventId, streamSequence: seq, result: 'processed' },
    ])

    service.child.kill('SIGTERM')
    expect(await service.exited).toEqual({ code: 0, signal: null })
    expect(service.output()).not.toContain(SERVICE_PASSWORD)
  })

  it('finishes and acks the message in progress on SIGTERM, then exits with 0', async () => {
    const service = await startReadyService()
    const blocker = await db.owner.connect()
    try {
      await blocker.query('BEGIN')
      await blocker.query('LOCK TABLE received_messages IN ACCESS EXCLUSIVE MODE')
      await publishEvent(nats.js, registered('2026-10-28T08:00:00Z'))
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
    expect(await receivedMessages(db.pool)).toHaveLength(1)
    const info = await consumerInfo()
    expect(info.num_ack_pending).toBe(0)
    expect(info.ack_floor.stream_seq).toBe(1)
  })

  it.each(['fast', 'kill'] as const)(
    'survives a database outage (%s) while a message is processed and works after it',
    async (mode) => {
      const service = await startReadyService()
      await publishEvent(nats.js, registered('2026-10-28T08:00:00Z'))
      await vi.waitFor(async () => expect((await consumerInfo()).ack_floor.stream_seq).toBe(1), { timeout: 10_000 })
      const blocker = await db.owner.connect()
      blocker.on('error', () => {})
      await blocker.query('BEGIN')
      await blocker.query('LOCK TABLE received_messages IN ACCESS EXCLUSIVE MODE')
      await publishEvent(nats.js, parcel('parcel.accepted', '2026-10-28T08:15:00Z'))
      await vi.waitFor(async () => {
        const { rows } = await db.owner.query("SELECT 1 FROM pg_locks WHERE NOT granted AND relation = 'received_messages'::regclass")
        expect(rows).toHaveLength(1)
      })

      try {
        await db.postgres.stopServer(mode)
        blocker.release(true)

        await vi.waitFor(async () => {
          expect((await fetch(`${service.url}/health/ready`)).status).toBe(503)
        })
        expect((await fetch(`${service.url}/tracking/${SHIPMENT_ID}`)).status).toBe(503)
        // Long enough for a late error of the lost connection.
        await new Promise((resolve) => setTimeout(resolve, 500))
        expect((await fetch(`${service.url}/health/live`)).status).toBe(200)
        expect(service.child.exitCode).toBeNull()
      } finally {
        await db.postgres.startServer()
      }

      expect((await fetch(`${service.url}/health/ready`)).status).toBe(200)
      // The interrupted message waited in process (ADR-0015) and is processed, like a new one.
      const { seq } = await publishEvent(nats.js, parcel('parcel.arrived_at_hub', '2026-10-28T09:30:00Z'))
      await vi.waitFor(async () => expect((await consumerInfo()).ack_floor.stream_seq).toBe(seq), { timeout: 40_000 })
      const rows = await receivedMessages(db.pool)
      expect(rows.map((row) => row.stream_sequence)).toEqual(['1', '2', String(seq)])
      expect((await consumerInfo()).num_redelivered).toBe(0)
      const res = await fetch(`${service.url}/tracking/${SHIPMENT_ID}`)
      expect(await res.json()).toMatchObject({ status: 'AT_HUB' })
    },
    60_000,
  )

  it('e. ends within 8 s on SIGTERM while a message waits for the database; the message is processed after the restart', async () => {
    const service = await startReadyService()
    await db.postgres.stopServer()
    let restarted = false
    try {
      const { seq } = await publishEvent(nats.js, registered('2026-10-28T08:00:00Z'))
      await vi.waitFor(() => expect(service.output()).toContain('transient error, retrying the message'), {
        timeout: 10_000,
      })

      const started = Date.now()
      service.child.kill('SIGTERM')
      expect(await service.exited).toEqual({ code: 0, signal: null })
      expect(Date.now() - started).toBeLessThan(8_000)
      expect(service.output()).toContain('stopping: message not finished, naked')
      const stopped = await consumerInfo()
      expect(stopped.ack_floor.stream_seq).toBe(0)

      await db.postgres.startServer()
      restarted = true
      await startReadyService()
      await vi.waitFor(async () => expect((await consumerInfo()).ack_floor.stream_seq).toBe(seq), { timeout: 10_000 })
      expect(await receivedMessages(db.pool)).toHaveLength(1)
      expect(await quarantined()).toEqual([])
    } finally {
      if (!restarted) await db.postgres.startServer()
    }
  }, 60_000)

  it('f. shuts down without an error and with exit code 0 while NATS is unavailable', async () => {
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
      expect(service.output()).toContain('shutdown complete')
    } finally {
      await nats.startServer()
    }
  }, 60_000)

  it('exits with 1 when its port is taken', async () => {
    // Not a second service: it would fail on the instance lock first.
    const taken = createServer().listen(0, '127.0.0.1')
    await once(taken, 'listening')
    try {
      const { code, output } = await startServiceExpectingFailure({
        TRACKING_DATABASE_URL: db.serviceUrl,
        NATS_URL: nats.url,
        TRACKING_PORT: String((taken.address() as AddressInfo).port),
      })

      expect(code).toBe(1)
      expect(output).toContain('startup failed')
      expect(output).toContain('EADDRINUSE')
    } finally {
      taken.close()
    }
  })

  it('GET /metrics returns the consumer backlog, and consumer null within about a second when NATS is down', async () => {
    const service = await startReadyService()
    const { seq } = await publishEvent(nats.js, registered('2026-10-28T08:00:00Z'))
    await vi.waitFor(async () => expect((await consumerInfo()).ack_floor.stream_seq).toBe(seq), { timeout: 10_000 })

    const up = await fetch(`${service.url}/metrics`)
    expect(up.status).toBe(200)
    expect(await up.json()).toEqual({
      rebuilding: false,
      consumer: { name: 'tracking', pending: 0, ackPending: 0, redelivered: 0 },
    })

    await nats.stopServer()
    try {
      const started = Date.now()
      const down = await fetch(`${service.url}/metrics`)
      expect(down.status).toBe(200)
      expect(await down.json()).toEqual({ rebuilding: false, consumer: null })
      expect(Date.now() - started).toBeLessThan(2_000)
    } finally {
      await nats.startServer()
    }
  }, 60_000)

  it('GET /metrics answers 200 with rebuilding null and the consumer backlog while the database is down', async () => {
    const service = await startReadyService()
    await db.postgres.stopServer()
    try {
      // Not processed while the database is down: pending, or taken by a pull that was already waiting.
      await publishEvent(nats.js, registered('2026-10-28T08:00:00Z'))

      const res = await fetch(`${service.url}/metrics`)

      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body).toMatchObject({ rebuilding: null, consumer: { name: 'tracking' } })
      expect(body.consumer.pending + body.consumer.ackPending).toBe(1)
    } finally {
      await db.postgres.startServer()
    }

    await vi.waitFor(async () => expect((await (await fetch(`${service.url}/metrics`)).json()).rebuilding).toBe(false), {
      timeout: 10_000,
    })
  }, 60_000)
})

describe('lost database (ADR-0017 R8)', () => {
  const LOST =
    `Tracking's database is empty, but consumer tracking has already acked 1 delivery: ` +
    `Tracking's data was lost. Run pnpm tracking:rebuild, see RUNBOOK.md, Restoring or losing Tracking's database.`

  /** The "tracking" consumer acks what is published, in this process; nothing else runs. */
  async function consumeInProcess(publishMessages: () => Promise<void>) {
    await setupNats(nats.jsm)
    const consumer = await startTrackingConsumer({
      js: jetstream(nats.nc),
      pool: db.pool,
      log: memoryLog().log,
      timing: TEST_TIMING,
    })
    try {
      await publishMessages()
      await waitUntilAcked(nats)
    } finally {
      await consumer.stop()
    }
  }

  /** One message processed and acked, then the database is emptied: a lost database. */
  async function loseDatabase() {
    await consumeInProcess(() => publish(nats, registered('2026-10-28T08:00:00Z')))
    expect(await receivedMessages(db.pool)).toHaveLength(1)
    await clearTables(db.owner)
    expect((await consumerInfo()).ack_floor.consumer_seq).toBe(1)
  }

  it('refuses to start with exit 1 when the database is empty but the consumer has acked a delivery', async () => {
    await loseDatabase()
    // Would be consumed if the consumer started.
    await publish(nats, parcel('parcel.accepted', '2026-10-28T08:15:00Z'))

    const { code, output } = await startServiceExpectingFailure({ TRACKING_DATABASE_URL: db.serviceUrl, NATS_URL: nats.url })

    expect(code).toBe(1)
    expect(output).toMatch(/"level":60.*"msg":"startup failed"/)
    expect(output).toContain(LOST)
    expect(output).toContain('cleanup after a failed start complete')
    expect(output).not.toContain('NATS connected and verified')
    expect(output).not.toContain(SERVICE_PASSWORD)
    expect(output).not.toContain(db.serviceUrl)
    // The consumer never started: nothing written, nothing acked.
    expect(await receivedMessages(db.pool)).toEqual([])
    const info = await consumerInfo()
    expect(info.ack_floor.consumer_seq).toBe(1)
    expect(info.num_pending).toBe(1)
  })

  it('starts with an empty database and a fresh consumer, also after messages outside its filter', async () => {
    await setupNats(nats.jsm)
    await nats.js.publish(SUBJECTS.slaBreached, '{}')

    const service = await startReadyService()

    const { seq } = await publishEvent(nats.js, registered('2026-10-28T08:00:00Z'))
    await vi.waitFor(async () => expect((await consumerInfo()).ack_floor.stream_seq).toBe(seq), { timeout: 10_000 })
    expect(await receivedMessages(db.pool)).toHaveLength(1)
    expect(service.output()).not.toContain(LOST)
  })

  it('starts with an empty database and an acked delivery while the rebuild marker exists', async () => {
    // Without the marker this state is refused (first test).
    await loseDatabase()
    await insertRebuildMarker(db.owner)

    const service = await startReadyService()

    expect(service.output()).not.toContain(LOST)
    // Caught up with the stream: the marker is deleted as after a replay.
    await vi.waitFor(async () => expect(await findRebuildMarker(db.pool)).toBeNull(), { timeout: 10_000 })
  })

  it('logs a failing database query of the check as a failed startup check, not as waiting for NATS, and retries it', async () => {
    await setupNats(nats.jsm)
    // The check's query waits for this lock until the pool's statement timeout (5 s).
    const blocker = await db.owner.connect()
    let service: TestProcess & { url: string }
    try {
      await blocker.query('BEGIN')
      await blocker.query('LOCK TABLE received_messages IN ACCESS EXCLUSIVE MODE')
      service = await startLiveService(nats.url)
      await vi.waitFor(() => expect(service.output()).toContain('startup check failed, will retry'), { timeout: 15_000 })
      await blocker.query('ROLLBACK')
    } finally {
      blocker.release()
    }

    await vi.waitFor(() => expect(service.output()).toContain('NATS connected and verified'), { timeout: 15_000 })
    const lines = service.output().split('\n').filter((line) => line.startsWith('{')).map((line) => JSON.parse(line))
    expect(lines.filter((line) => line.msg === 'startup check failed, will retry')).toMatchObject([
      {
        level: 30,
        step: 'verify',
        err: { type: 'DatabaseUnavailableError', message: expect.stringContaining('statement timeout') },
      },
    ])
    expect(service.output()).not.toContain('waiting for NATS')
    expect(service.output()).not.toContain(SERVICE_PASSWORD)
  }, 40_000)

  it('starts when the database holds only quarantine rows', async () => {
    await consumeInProcess(() => nats.js.publish('logistics.parcel.accepted.v1', '{not json').then(() => {}))
    expect(await receivedMessages(db.pool)).toEqual([])
    expect(await quarantined()).toHaveLength(1)
    expect((await consumerInfo()).ack_floor.consumer_seq).toBe(1)

    const service = await startReadyService()

    expect(service.output()).not.toContain(LOST)
  })
})

describe('instance lock (ADR-0017 R2)', () => {
  let admin: pg.Pool
  let other: pg.Client | null = null

  beforeAll(() => {
    admin = new pg.Pool({ connectionString: db.postgres.url('postgres', 'tracking_db') })
    admin.on('error', () => {})
  })

  afterAll(async () => {
    await admin?.end()
  })

  afterEach(async () => {
    await other?.end()
    other = null
  })

  async function holderPid(): Promise<number | undefined> {
    const { rows } = await admin.query<{ pid: number }>(
      `SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND classid = 0 AND objid = $1 AND granted`,
      [INSTANCE_LOCK_KEY],
    )
    return rows[0]?.pid
  }

  it('fails to start while a rebuild holds the lock', async () => {
    await setupNats(nats.jsm)
    other = await tryInstanceLock(db.ownerUrl)
    expect(other).not.toBeNull()

    const { code, output } = await startServiceExpectingFailure({ TRACKING_DATABASE_URL: db.serviceUrl, NATS_URL: nats.url })

    expect(code).toBe(1)
    expect(output).toContain('"level":60')
    expect(output).toContain('Tracking is already running or a rebuild is in progress')
    // Before HTTP and NATS.
    expect(output).not.toContain('Server listening')
    expect(output).not.toContain('NATS connected')
  })

  it('a second instance fails to start', async () => {
    await startReadyService()

    const { code, output } = await startServiceExpectingFailure({ TRACKING_DATABASE_URL: db.serviceUrl, NATS_URL: nats.url })

    expect(code).toBe(1)
    expect(output).toContain('Tracking is already running or a rebuild is in progress')
  })

  it('takes the lock again after its connection is lost and goes on consuming', async () => {
    const service = await startReadyService()
    await admin.query('SELECT pg_terminate_backend($1)', [await holderPid()])

    await vi.waitFor(() => expect(service.output()).toContain('instance lock taken again, consuming resumed'), {
      timeout: 10_000,
    })
    expect(service.output()).toContain('instance lock connection lost, consuming paused')
    const { seq } = await publishEvent(nats.js, registered('2026-10-28T08:00:00Z'))
    await vi.waitFor(async () => expect((await consumerInfo()).ack_floor.stream_seq).toBe(seq), { timeout: 10_000 })
    expect(service.child.exitCode).toBeNull()
  }, 30_000)

  it('exits with 1 when another process took the lock while its connection was lost', async () => {
    const service = await startReadyService()
    await admin.query('SELECT pg_terminate_backend($1)', [await holderPid()])
    await vi.waitFor(
      async () => {
        other = await tryInstanceLock(db.ownerUrl)
        expect(other).not.toBeNull()
      },
      { interval: 5 },
    )

    expect((await service.exited).code).toBe(1)
    expect(service.output()).toMatch(/"level":60.*Tracking is already running or a rebuild is in progress/)
    expect(service.output()).toContain('shutdown complete')
  }, 30_000)
})
