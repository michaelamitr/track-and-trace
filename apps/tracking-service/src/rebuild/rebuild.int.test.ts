import { once } from 'node:events'
import { createServer, type AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import { jetstream } from '@nats-io/jetstream'
import { startProcess, startService, stopAllProcesses } from '@tt/lifecycle/testing'
import { LOGISTICS_STREAM, setupNats, type ConsumeHandle } from '@tt/messaging'
import { startNats, type TestNats } from '@tt/messaging/testing'
import type pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { startTrackingConsumer } from '../consumer.js'
import { findRebuildMarker, insertRebuildMarker } from '../db/rebuild-state.js'
import { holdInstanceLock, tryInstanceLock, type InstanceLock } from '../instance-lock.js'
import { verifyDatabaseNotLost } from '../lost-database.js'
import { parcel, registered, SHIPMENT_ID } from '../test-events.js'
import {
  clearTables,
  memoryLog,
  publish,
  quarantinedEvents,
  startTestDatabase,
  TEST_TIMING,
  waitUntilAcked,
  type TestDatabase,
} from '../test-support.js'
import type { ComposeControl } from './compose.js'
import { EXIT, runRebuild, type RebuildOptions } from './rebuild.js'
import { describeSize, readCounts, readReadModel } from './snapshot.js'

// ADR-0017: `pnpm tracking:rebuild` against Testcontainers, with Tracking run
// in this process (lock + the real "tracking" consumer) and a fake compose.

const PACKAGE_DIR = fileURLToPath(new URL('../..', import.meta.url))
const OTHER_SHIPMENT_ID = '7c9e6679-7425-40de-944b-e07fc1f90ae7'

let db: TestDatabase
let nats: TestNats
let tracking: { lock: InstanceLock; consumer: ConsumeHandle } | undefined
let logged: ReturnType<typeof memoryLog>
let held: pg.Client | null = null

beforeAll(async () => {
  ;[db, nats] = await Promise.all([startTestDatabase(), startNats()])
})

afterAll(async () => {
  await Promise.all([db?.stop(), nats?.stop()])
})

beforeEach(async () => {
  await clearTables(db.owner)
  await nats.jsm.streams.delete(LOGISTICS_STREAM.name).catch(() => {})
  await setupNats(nats.jsm)
  logged = memoryLog()
})

afterEach(async () => {
  await stopAllProcesses()
  await stopTracking()
  await held?.end()
  held = null
})

/** Tracking as main.ts runs it: the instance lock first, the check of ADR-0017 R8, then the consumer paused by the lock. */
async function startTracking(): Promise<void> {
  const lock = await holdInstanceLock({ connectionString: db.serviceUrl, log: logged.log, onTakenByOther: () => {} })
  try {
    await verifyDatabaseNotLost({ pool: db.pool, jsm: nats.jsm })
  } catch (err) {
    await lock.release()
    throw err
  }
  const consumer = await startTrackingConsumer({
    js: jetstream(nats.nc),
    pool: db.pool,
    log: logged.log,
    whenLockHeld: () => lock.whenHeld(),
    timing: TEST_TIMING,
  })
  tracking = { lock, consumer }
}

async function stopTracking(): Promise<void> {
  const running = tracking
  tracking = undefined
  await running?.consumer.stop()
  await running?.lock.release()
}

/** Records the calls; stop and start the in-process Tracking like compose would. */
function fakeCompose(behaviour: { stops?: boolean } = {}) {
  const calls: string[] = []
  const control: ComposeControl = {
    async stop(service) {
      calls.push(`stop ${service}`)
      if (behaviour.stops ?? true) await stopTracking()
    },
    async start(service) {
      calls.push(`start ${service}`)
      await startTracking()
    },
  }
  return { calls, control }
}

async function rebuild(overrides: Partial<RebuildOptions> = {}) {
  const lines: string[] = []
  const options: RebuildOptions = {
    databaseUrl: db.ownerUrl,
    jsm: nats.jsm,
    useCompose: true,
    compose: fakeCompose().control,
    timeoutMs: 20_000,
    timing: { pollMs: 50, progressMs: 200 },
    ...overrides,
    // An overriding print only observes; every line is collected.
    print(line) {
      lines.push(line)
      overrides.print?.(line)
    },
  }
  const code = await runRebuild(options)
  return { code, lines, output: lines.join('\n') }
}

/** Dev mode: Tracking is started when the rebuild asks for it. */
function devMode(compose = fakeCompose()) {
  return {
    useCompose: false,
    compose: compose.control,
    print(line: string) {
      if (line.includes('Start Tracking now (pnpm dev:tracking)')) void startTracking()
    },
  }
}

async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  server.close()
  await once(server, 'close')
  return port
}

/** The real main.ts in its own process. */
async function startMain() {
  return startService({
    cwd: PACKAGE_DIR,
    env: { TRACKING_DATABASE_URL: db.serviceUrl, NATS_URL: nats.url, TRACKING_PORT: String(await freePort()) },
  })
}

const streamMessageCount = async () => (await nats.jsm.streams.info(LOGISTICS_STREAM.name)).state.messages
const consumerInfo = () => nats.jsm.consumers.info(LOGISTICS_STREAM.name, 'tracking')

/**
 * A duplicate, out-of-order scans, a late scan, a scan before its registration,
 * an anomaly after delivery, a conflict and an INVALID message.
 */
async function publishJourney() {
  const registration = registered('2026-10-28T08:00:00Z')
  const accepted = parcel('parcel.accepted', '2026-10-28T08:15:00Z', { receivedAt: '2026-10-28T15:00:00Z' })
  const atHub = parcel('parcel.arrived_at_hub', '2026-10-28T09:30:00Z')
  const duplicate = { ...atHub, receivedAt: '2026-10-28T09:31:00Z' }
  const conflicting = { ...atHub, data: { ...atHub.data, scannerId: 'SCANNER-99' } }
  const outForDelivery = parcel('parcel.out_for_delivery', '2026-10-28T12:00:00Z')
  const delivered = parcel('parcel.delivered', '2026-10-28T14:00:00Z', { facilityId: 'DOOR-BRNO' })
  const afterDelivery = parcel('parcel.arrived_at_hub', '2026-10-29T08:15:00Z', { facilityId: 'DEPOT-OSTRAVA' })
  const other = { shipmentId: OTHER_SHIPMENT_ID }
  const otherScan = parcel('parcel.accepted', '2026-10-28T10:00:00Z', other)
  const otherRegistration = registered('2026-10-28T09:00:00Z', other)

  await publish(nats, otherScan, atHub, registration, duplicate, conflicting, outForDelivery)
  await nats.js.publish('logistics.parcel.accepted.v1', '{not json')
  // Late: scanned in the morning, received in the afternoon.
  await publish(nats, delivered, accepted, afterDelivery, otherRegistration)
}

/** Processes the journey with a running Tracking, which is still running afterwards. */
async function processedJourney() {
  await startTracking()
  await publishJourney()
  await waitUntilAcked(nats)
  const readModel = await readReadModel(db.pool)
  expect(readModel.shipments).toHaveLength(2)
  expect(readModel.conflicts).toHaveLength(1)
  expect(readModel.history.some((entry) => entry.is_anomaly)).toBe(true)
  return {
    readModel,
    counts: await readCounts(db.pool),
    quarantine: await quarantinedEvents(db.pool),
    updatedAt: (await db.pool.query('SELECT max(updated_at) AS at FROM shipment_tracking')).rows[0].at as Date,
    messages: await streamMessageCount(),
  }
}

describe('AC-05: rebuild by event replay', () => {
  it('rebuilds an identical read model, quarantines the INVALID message again and publishes nothing', async () => {
    const before = await processedJourney()
    const compose = fakeCompose()

    const { code, output } = await rebuild({ compose: compose.control })

    expect(code, output).toBe(EXIT.done)
    expect(compose.calls).toEqual(['stop tracking-service', 'start tracking-service'])
    expect(output).toContain(`4. Snapshot taken: ${describeSize(before.readModel)}.`)
    expect(output).toContain('Quarantine rows deleted: INVALID 1, PROCESSING_FAILED 0.')
    expect(output).toContain(`identical: ${describeSize(before.readModel)}`)
    expect(output).toContain('quarantine: INVALID 1, PROCESSING_FAILED 0 → INVALID 1, PROCESSING_FAILED 0')

    expect(await readReadModel(db.pool)).toEqual(before.readModel)
    expect(await readCounts(db.pool)).toEqual(before.counts)
    // Rebuilt, not left alone: written again by the replay.
    const { rows } = await db.pool.query('SELECT min(updated_at) AS at FROM shipment_tracking')
    expect(rows[0].at.getTime()).toBeGreaterThan(before.updatedAt.getTime())
    const quarantine = await quarantinedEvents(db.pool)
    expect(quarantine.map((row) => [row.reason, row.stream_sequence, row.raw_message])).toEqual(
      before.quarantine.map((row) => [row.reason, row.stream_sequence, row.raw_message]),
    )
    expect(quarantine[0].detected_at.getTime()).toBeGreaterThan(before.quarantine[0].detected_at.getTime())
    // Tracking publishes nothing: no new business events, so no new notifications.
    expect(await streamMessageCount()).toBe(before.messages)
    expect(await findRebuildMarker(db.pool)).toBeNull()
    expect(logged.lines.filter((line) => line.msg === 'rebuild finished: caught up with the stream')).toHaveLength(1)
  }, 60_000)

  it('rebuilds a lost database: Tracking refuses to start before, nothing to compare, the read model is back', async () => {
    const before = await processedJourney()
    await stopTracking()
    // The database is lost and migrated again: empty tables.
    await clearTables(db.owner)

    // ADR-0017 R8: main.ts refuses to start on it.
    const refused = await startMain()
    expect((await refused.exited).code).toBe(1)
    expect(refused.output()).toContain("Tracking's data was lost. Run pnpm tracking:rebuild")
    await expect(startTracking()).rejects.toThrow("Tracking's data was lost")

    const { code, output } = await rebuild()

    expect(code, output).toBe(EXIT.done)
    expect(output).toContain('4. The read model is empty (for example a lost database): nothing to compare afterwards.')
    expect(output).toContain(`Nothing to compare. Rebuilt read model: ${describeSize(before.readModel)}.`)
    expect(await readReadModel(db.pool)).toEqual(before.readModel)

    // Restored: main.ts starts again (after the in-process Tracking has released the lock).
    await stopTracking()
    const main = await startMain()
    await vi.waitFor(() => expect(main.output()).toContain('NATS connected and verified'), { timeout: 15_000 })
    expect(main.output()).not.toContain('data was lost')
  }, 60_000)

  it('reports a difference and exits with 1', async () => {
    await processedJourney()
    // The stored read model was wrong; the replay corrects it.
    await db.owner.query(`UPDATE shipment_tracking SET tracking_number = 'PF-WRONG' WHERE shipment_id = $1`, [SHIPMENT_ID])

    const { code, output } = await rebuild()

    expect(code).toBe(EXIT.failed)
    expect(output).toContain('The read model differs from the snapshot (1 differences):')
    expect(output).toContain(
      `- shipment_tracking (shipment_id=${SHIPMENT_ID}): tracking_number was "PF-WRONG", is "PF-4821093375"`,
    )
  }, 60_000)
})

describe('crash safety', () => {
  it('a failure after the consumer reset and before the tables are emptied keeps the rows; a rerun gives the same result', async () => {
    const before = await processedJourney()

    const failed = await rebuild({
      afterConsumerReset: () => Promise.reject(new Error('crashed between step 5 and 6')),
    })

    expect(failed.code).toBe(EXIT.failed)
    expect(failed.output).toContain('Rebuild failed: crashed between step 5 and 6')
    expect(failed.output).toContain('tracking-service stays stopped. Running pnpm tracking:rebuild again is safe.')
    // Old rows plus a consumer at the start of the stream; no marker.
    expect(await readReadModel(db.pool)).toEqual(before.readModel)
    expect((await consumerInfo()).num_pending).toBe(before.messages)
    expect(await findRebuildMarker(db.pool)).toBeNull()
    expect(await tryInstanceLock(db.ownerUrl).then((client) => client?.end().then(() => true))).toBe(true)

    const rerun = await rebuild()

    expect(rerun.code, rerun.output).toBe(EXIT.done)
    expect(rerun.output).toContain(`identical: ${describeSize(before.readModel)}`)
    expect(await readReadModel(db.pool)).toEqual(before.readModel)
  }, 60_000)

  it('after that failure, starting Tracking without a rerun replays over the stored rows to the same read model', async () => {
    const before = await processedJourney()
    await rebuild({ afterConsumerReset: () => Promise.reject(new Error('crash')) })

    await startTracking()
    await waitUntilAcked(nats)

    expect(await readReadModel(db.pool)).toEqual(before.readModel)
    expect(await readCounts(db.pool)).toEqual(before.counts)
  }, 60_000)
})

describe('the instance lock', () => {
  it('refuses with exit 2 while Tracking holds the lock, and changes nothing', async () => {
    const before = await processedJourney()
    const compose = fakeCompose()

    const { code, output } = await rebuild({ useCompose: false, compose: compose.control })

    expect(code).toBe(EXIT.lockHeld)
    expect(output).toContain('Tracking is still running, or another rebuild is in progress: the instance lock is held.')
    expect(output).toContain('Compose mode: docker compose stop tracking-service')
    expect(output).toContain('Dev mode: stop pnpm dev:tracking (Ctrl+C)')
    expect(compose.calls).toEqual([])
    expect(await readReadModel(db.pool)).toEqual(before.readModel)
    expect((await consumerInfo()).num_pending).toBe(0)
    expect(await findRebuildMarker(db.pool)).toBeNull()
  }, 60_000)

  it('refuses in compose mode too when the lock is still held after the stop (a dev Tracking)', async () => {
    await processedJourney()
    const compose = fakeCompose({ stops: false })

    const { code } = await rebuild({ compose: compose.control })

    expect(code).toBe(EXIT.lockHeld)
    expect(compose.calls).toEqual(['stop tracking-service'])
  }, 60_000)

  it('Tracking cannot take the lock while the reset runs', async () => {
    await processedJourney()
    const results: string[] = []

    const { code } = await rebuild({
      afterConsumerReset: async () => {
        await holdInstanceLock({ connectionString: db.serviceUrl, log: logged.log, onTakenByOther: () => {} }).then(
          (lock) => lock.release().then(() => results.push('taken')),
          (err: Error) => results.push(err.message),
        )
      },
    })

    expect(code).toBe(EXIT.done)
    expect(results).toEqual(['Tracking is already running or a rebuild is in progress'])
  }, 60_000)
})

describe('dev mode (--no-compose)', () => {
  it('never calls compose, sets the marker before asking to start Tracking, and waits for it', async () => {
    const before = await processedJourney()
    await stopTracking()
    const compose = fakeCompose()
    const markers: (Date | null)[] = []
    const dev = devMode(compose)

    const { code, output } = await rebuild({
      ...dev,
      print(line) {
        if (line.includes('Start Tracking now')) void findRebuildMarker(db.pool).then((marker) => markers.push(marker))
        dev.print(line)
      },
    })

    expect(code, output).toBe(EXIT.done)
    expect(compose.calls).toEqual([])
    expect(output).toContain('1. Dev mode (--no-compose): Tracking must already be stopped.')
    expect(output).toContain('7. Lock released. Start Tracking now (pnpm dev:tracking)')
    expect(markers).toEqual([expect.any(Date)])
    expect(await readReadModel(db.pool)).toEqual(before.readModel)
  }, 60_000)
})

describe('the rebuild marker', () => {
  it('times out with a hint and exit 1 while Tracking is not started; a rerun skips the snapshot and finishes', async () => {
    const before = await processedJourney()
    await stopTracking()

    const timedOut = await rebuild({ useCompose: false, timeoutMs: 1_000 })

    expect(timedOut.code).toBe(EXIT.failed)
    expect(timedOut.output).toContain('Tracking did not finish the replay within 1 s.')
    expect(timedOut.output).toContain('GET /metrics')
    expect(timedOut.output).toMatch(new RegExp(`Replaying: ${before.messages} messages pending, 0 in progress\\.`))
    expect(await findRebuildMarker(db.pool)).not.toBeNull()

    const rerun = await rebuild(devMode())

    expect(rerun.code, rerun.output).toBe(EXIT.done)
    expect(rerun.output).toMatch(/3\. A previous rebuild \(started .*\) did not finish/)
    expect(rerun.output).toContain('4. Snapshot skipped.')
    expect(rerun.output).toContain(`Nothing to compare. Rebuilt read model: ${describeSize(before.readModel)}.`)
    expect(await readReadModel(db.pool)).toEqual(before.readModel)
  }, 60_000)

  it('is deleted by Tracking after an empty fetch', async () => {
    await startTracking()
    await insertRebuildMarker(db.owner)

    await vi.waitFor(async () => expect(await findRebuildMarker(db.pool)).toBeNull(), { timeout: 5_000 })
    expect(logged.lines.filter((line) => line.msg === 'rebuild finished: caught up with the stream')).toHaveLength(1)
  })

  it('is deleted by Tracking after the last pending message, not before', async () => {
    await publish(nats, registered('2026-10-28T08:00:00Z'), parcel('parcel.accepted', '2026-10-28T08:15:00Z'))
    await insertRebuildMarker(db.owner)
    const consumer = await startTrackingConsumer({
      js: jetstream(nats.nc),
      pool: db.pool,
      log: logged.log,
      // Long pulls: no empty fetch happens during this test.
      timing: { ...TEST_TIMING, fetchExpiresMs: 30_000 },
    })
    try {
      await waitUntilAcked(nats)
      await vi.waitFor(async () => expect(await findRebuildMarker(db.pool)).toBeNull(), { timeout: 2_000 })
    } finally {
      await consumer.stop()
    }
    const order = logged.lines
      .filter((line) => line.msg === 'event handled' || line.msg === 'rebuild finished: caught up with the stream')
      .map((line) => (line.msg === 'event handled' ? `message ${line.streamSequence}` : 'marker deleted'))
    expect(order).toEqual(['message 1', 'message 2', 'marker deleted'])
  })
})

describe('the command', () => {
  function runCli(args: string[], env: Record<string, string>) {
    return startProcess({ cwd: PACKAGE_DIR, args: ['--import', 'tsx', 'src/rebuild/cli.ts', ...args], env })
  }

  it('exits with 2 while the lock is held, without printing the database URL', async () => {
    held = await tryInstanceLock(db.serviceUrl)
    const cli = runCli(['--no-compose'], { TRACKING_MIGRATIONS_DATABASE_URL: db.ownerUrl, NATS_URL: nats.url })

    expect((await cli.exited).code).toBe(EXIT.lockHeld)
    expect(cli.output()).toContain('the instance lock is held')
    expect(cli.output()).not.toContain('testtrackingowner')
  })

  it('exits with 1 when TRACKING_MIGRATIONS_DATABASE_URL is missing or an argument is unknown', async () => {
    const missing = runCli(['--no-compose'], { NATS_URL: nats.url })
    const unknown = runCli(['--bogus'], {})

    expect((await missing.exited).code).toBe(EXIT.failed)
    expect(missing.output()).toContain('TRACKING_MIGRATIONS_DATABASE_URL is not set')
    expect((await unknown.exited).code).toBe(EXIT.failed)
    expect(unknown.output()).toContain('Unknown argument "--bogus".')
  })
})
