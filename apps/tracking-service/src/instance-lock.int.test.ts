import { jetstream } from '@nats-io/jetstream'
import { LOGISTICS_STREAM, setupNats, type ConsumeHandle } from '@tt/messaging'
import { startNats, type TestNats } from '@tt/messaging/testing'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { startTrackingConsumer } from './consumer.js'
import {
  holdInstanceLock,
  INSTANCE_LOCK_KEY,
  InstanceLockHeldError,
  LOCK_HELD_MESSAGE,
  tryInstanceLock,
  type InstanceLock,
} from './instance-lock.js'
import { registered, SHIPMENT_ID } from './test-events.js'
import {
  clearTables,
  memoryLog,
  publish,
  readModel,
  startTestDatabase,
  TEST_TIMING,
  waitUntilAcked,
  type TestDatabase,
} from './test-support.js'

// ADR-0017 R2: one holder at a time, on a dedicated connection.

let db: TestDatabase
let nats: TestNats
// Superuser, to end the lock's session as a lost connection would.
let admin: pg.Pool
let locks: InstanceLock[] = []
let others: pg.Client[] = []
let consumer: ConsumeHandle | undefined
let logged: ReturnType<typeof memoryLog>

const FAST = { retryBaseMs: 100, retryMaxMs: 400 }

beforeAll(async () => {
  ;[db, nats] = await Promise.all([startTestDatabase({ restartable: true }), startNats()])
  admin = new pg.Pool({ connectionString: db.postgres.url('postgres', 'tracking_db') })
  admin.on('error', () => {})
})

afterAll(async () => {
  await admin?.end()
  await Promise.all([db?.stop(), nats?.stop()])
})

beforeEach(async () => {
  await db.postgres.startServer()
  logged = memoryLog()
})

afterEach(async () => {
  await consumer?.stop()
  consumer = undefined
  await Promise.all(locks.map((lock) => lock.release()))
  await Promise.all(others.map((client) => client.end().catch(() => {})))
  locks = []
  others = []
})

async function hold(onTakenByOther: (err: InstanceLockHeldError) => void = () => {}) {
  const lock = await holdInstanceLock({ connectionString: db.serviceUrl, log: logged.log, onTakenByOther, timing: FAST })
  locks.push(lock)
  return lock
}

/** Another process that takes the lock (a rebuild, a second instance). */
async function takeAsOther(): Promise<pg.Client | null> {
  const client = await tryInstanceLock(db.ownerUrl)
  if (client) others.push(client)
  return client
}

async function holderPids(): Promise<number[]> {
  const { rows } = await admin.query<{ pid: number }>(
    `SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND classid = 0 AND objid = $1 AND granted`,
    [INSTANCE_LOCK_KEY],
  )
  return rows.map((row) => row.pid)
}

/** Ends the session that holds the lock: Postgres releases the lock with it. */
async function killHolder(): Promise<void> {
  const pids = await holderPids()
  expect(pids).toHaveLength(1)
  await admin.query('SELECT pg_terminate_backend($1)', [pids[0]])
}

const msgs = () => logged.lines.map((line) => line.msg)

describe('taking the lock', () => {
  it('holds it on one session; nobody else gets it until it is released', async () => {
    const lock = await hold()
    expect(lock.held).toBe(true)
    expect(await holderPids()).toHaveLength(1)

    expect(await takeAsOther()).toBeNull()
    await expect(hold()).rejects.toThrow(new InstanceLockHeldError())
    expect(LOCK_HELD_MESSAGE).toBe('Tracking is already running or a rebuild is in progress')

    await lock.release()
    expect(await holderPids()).toEqual([])
    expect(await takeAsOther()).not.toBeNull()
  })

  it('works across roles: the rebuild (tracking_owner) blocks the service (tracking_service)', async () => {
    expect(await takeAsOther()).not.toBeNull()

    await expect(hold()).rejects.toBeInstanceOf(InstanceLockHeldError)
  })

  it('rejects with the connection error when Postgres is down', async () => {
    await db.postgres.stopServer()

    await expect(hold()).rejects.not.toBeInstanceOf(InstanceLockHeldError)
  })
})

describe('the lock connection is lost', () => {
  it('takes the lock again on a new session, logging the loss (warn) and the recovery', async () => {
    const lock = await hold()
    const [before] = await holderPids()
    await killHolder()

    await vi.waitFor(() => expect(msgs()).toContain('instance lock taken again, consuming resumed'), { timeout: 5_000 })
    expect(lock.held).toBe(true)
    await expect(lock.whenHeld()).resolves.toBeUndefined()
    const after = await holderPids()
    expect(after).toHaveLength(1)
    expect(after[0]).not.toBe(before)
    expect(msgs()).toEqual(['instance lock connection lost, consuming paused', 'instance lock taken again, consuming resumed'])
    expect(logged.lines[0]).toMatchObject({ level: 40 })
  })

  it('retries with a growing wait, logged as warn, while Postgres is down', async () => {
    const lock = await hold()
    await db.postgres.stopServer()
    try {
      await vi.waitFor(
        () => expect(msgs().filter((msg) => msg === 'taking the instance lock again failed, will retry').length).toBeGreaterThan(2),
        { timeout: 10_000 },
      )
      const retries = logged.lines.filter((line) => line.msg === 'taking the instance lock again failed, will retry')
      expect(logged.lines[0]).toMatchObject({ msg: 'instance lock connection lost, consuming paused', retryInMs: 100 })
      expect(retries.slice(0, 3).map((line) => line.retryInMs)).toEqual([200, 400, 400])
      expect(retries.every((line) => line.level === 40)).toBe(true)
      expect(lock.held).toBe(false)
    } finally {
      await db.postgres.startServer()
    }

    await vi.waitFor(() => expect(lock.held).toBe(true), { timeout: 10_000 })
  }, 30_000)

  it('calls onTakenByOther once when another process took the lock meanwhile, and stops retrying', async () => {
    const takenByOther = vi.fn()
    const lock = await hold(takenByOther)
    await killHolder()
    // Before the first retry of the service, which waits retryBaseMs.
    await vi.waitFor(async () => expect(await takeAsOther()).not.toBeNull(), { interval: 10 })

    await vi.waitFor(() => expect(takenByOther).toHaveBeenCalledOnce(), { timeout: 5_000 })
    expect(takenByOther.mock.calls[0]![0]).toBeInstanceOf(InstanceLockHeldError)
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(takenByOther).toHaveBeenCalledOnce()
    expect(lock.held).toBe(false)
  })
})

describe('consuming while the lock connection is lost', () => {
  beforeEach(async () => {
    await clearTables(db.owner)
    await nats.jsm.streams.delete(LOGISTICS_STREAM.name).catch(() => {})
    await setupNats(nats.jsm)
  })

  it('takes no message until the lock is taken again, then processes it', async () => {
    const lock = await hold()
    consumer = await startTrackingConsumer({
      js: jetstream(nats.nc),
      pool: db.pool,
      log: logged.log,
      whenLockHeld: () => lock.whenHeld(),
      timing: TEST_TIMING,
    })
    // While Postgres is down the lock cannot be taken again. Without the pause the
    // consumer would take the message and retry it in process (delivered 1).
    await db.postgres.stopServer()
    try {
      await vi.waitFor(() => expect(lock.held).toBe(false))
      // A pull that was already waiting ends within fetchExpiresMs.
      await new Promise((resolve) => setTimeout(resolve, TEST_TIMING.fetchExpiresMs + 500))

      await publish(nats, registered('2026-10-28T08:00:00Z'))
      await new Promise((resolve) => setTimeout(resolve, 1_500))

      const info = await nats.jsm.consumers.info(LOGISTICS_STREAM.name, 'tracking')
      expect(info.delivered.consumer_seq).toBe(0)
      expect(info.num_pending).toBe(1)
    } finally {
      await db.postgres.startServer()
    }

    await vi.waitFor(() => expect(lock.held).toBe(true), { timeout: 10_000 })
    await waitUntilAcked(nats)
    expect((await readModel(db.pool, SHIPMENT_ID))?.state.status).toBe('REGISTERED')
  }, 30_000)
})
