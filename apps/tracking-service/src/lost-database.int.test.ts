import { jetstream } from '@nats-io/jetstream'
import { SUBJECTS } from '@tt/contracts'
import { LOGISTICS_STREAM, setupNats, type ConsumeHandle } from '@tt/messaging'
import { startNats, type TestNats } from '@tt/messaging/testing'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { startTrackingConsumer } from './consumer.js'
import { findRebuildMarker, insertRebuildMarker } from './db/rebuild-state.js'
import { parcel, registered } from './test-events.js'
import { clearTables, memoryLog, publish, startTestDatabase, TEST_TIMING, waitUntilAcked, type TestDatabase } from './test-support.js'

// ADR-0017 R8 relies on ack_floor.consumer_seq counting only the deliveries of
// the "tracking" consumer: messages outside its filter must never raise it,
// or an empty stream prefix of sla.breached messages would look like acked work.

let db: TestDatabase
let nats: TestNats
let consumer: ConsumeHandle | undefined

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
})

afterEach(async () => {
  await consumer?.stop()
  consumer = undefined
})

const consumerInfo = () => nats.jsm.consumers.info(LOGISTICS_STREAM.name, 'tracking')

/** Outside the "tracking" filter (shipment.registered, parcel.>). */
async function publishOutsideFilter(count: number) {
  for (let i = 0; i < count; i++) await nats.js.publish(SUBJECTS.slaBreached, '{}')
}

/**
 * Waits for two empty fetches of the running consumer (each deletes the marker
 * through onIdle), so at least one whole pull began after everything published
 * so far.
 */
async function waitForEmptyFetches() {
  for (let i = 0; i < 2; i++) {
    await insertRebuildMarker(db.owner)
    await vi.waitFor(async () => expect(await findRebuildMarker(db.pool)).toBeNull(), { timeout: 5_000 })
  }
}

describe('ack_floor.consumer_seq of the "tracking" consumer (ADR-0017 R8)', () => {
  it('is never raised by messages outside the filter, before, between and after its own deliveries', async () => {
    const logged = memoryLog()
    await publishOutsideFilter(3)
    consumer = await startTrackingConsumer({ js: jetstream(nats.nc), pool: db.pool, log: logged.log, timing: TEST_TIMING })

    await waitForEmptyFetches()
    const before = await consumerInfo()
    expect(before.num_pending).toBe(0)
    expect(before.delivered.consumer_seq).toBe(0)
    expect(before.ack_floor.consumer_seq).toBe(0)

    await publish(nats, registered('2026-10-28T08:00:00Z'))
    await waitUntilAcked(nats)
    expect((await consumerInfo()).ack_floor.consumer_seq).toBe(1)

    await publishOutsideFilter(3)
    await publish(nats, parcel('parcel.accepted', '2026-10-28T08:15:00Z'))
    await waitUntilAcked(nats)
    const between = await consumerInfo()
    expect(between.ack_floor.consumer_seq).toBe(2)
    // Stream sequence 8: 3 + 1 + 3 + 1. The stream sequence counts every subject, the consumer's does not.
    expect(between.ack_floor.stream_seq).toBe(8)

    await publishOutsideFilter(3)
    await waitForEmptyFetches()
    const after = await consumerInfo()
    expect(after.delivered.consumer_seq).toBe(2)
    expect(after.ack_floor.consumer_seq).toBe(2)
    expect(after.num_pending).toBe(0)
  }, 30_000)
})
