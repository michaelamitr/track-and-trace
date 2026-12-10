import type { JetStreamClient } from '@nats-io/jetstream'
import { ensureStream, LOGISTICS_STREAM } from '@tt/messaging'
import { startNats, streamMessages, type TestNats } from '@tt/messaging/testing'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { insertOutboxEvent } from './insert.js'
import { publishOutboxBatch, startOutboxRelay, type OutboxRelay } from './relay.js'
import { countingJetStream, quietLog, sampleEvent, startTestDatabase, type TestDatabase } from './test-support.js'

// The technique only (ADR-0009): one outbox table in a test database, real NATS.
// The services' own tests cover their tables and when they write a row.

let db: TestDatabase
let nats: TestNats
const relays: OutboxRelay[] = []

beforeAll(async () => {
  ;[db, nats] = await Promise.all([startTestDatabase(), startNats()])
})

afterAll(async () => {
  await Promise.all([db?.stop(), nats?.stop()])
})

beforeEach(async () => {
  await db.pool.query('DELETE FROM outbox')
  await nats.jsm.streams.delete(LOGISTICS_STREAM.name).catch(() => {})
  await ensureStream(nats.jsm)
})

afterEach(async () => {
  await Promise.all(relays.splice(0).map((relay) => relay.stop()))
})

function relay(js: JetStreamClient, batchSize = 5) {
  const started = startOutboxRelay({ pool: db.pool, js, intervalMs: 20, batchSize, maxBackoffMs: 200, log: quietLog })
  relays.push(started)
  return started
}

/** One transaction per row, so created_at differs. */
async function addEvents(count: number): Promise<string[]> {
  const ids: string[] = []
  for (let i = 0; i < count; i++) {
    const event = sampleEvent()
    await insertOutboxEvent(db.pool, event)
    ids.push(event.eventId)
  }
  return ids
}

async function publishedIds(): Promise<string[]> {
  const { rows } = await db.pool.query<{ event_id: string }>(
    'SELECT event_id FROM outbox WHERE published_at IS NOT NULL ORDER BY created_at',
  )
  return rows.map((row) => row.event_id)
}

describe('@tt/outbox relay', () => {
  it('publishes in order of creation with msgID = eventId and marks the rows', async () => {
    const ids = await addEvents(3)

    await expect(publishOutboxBatch(db.pool, nats.js, 10)).resolves.toBe(3)

    expect(await publishedIds()).toEqual(ids)
    const messages = await streamMessages(nats.jsm)
    expect(messages.map((m) => [m.msgId, m.event.eventId, m.subject])).toEqual(
      ids.map((id) => [id, id, 'logistics.shipment.registered.v1']),
    )
    await expect(publishOutboxBatch(db.pool, nats.js, 10)).resolves.toBe(0)
  })

  it('two relays publish every row exactly once (SKIP LOCKED)', async () => {
    const ids = await addEvents(30)
    const counter = countingJetStream(nats.js, { before: () => new Promise((resolve) => setTimeout(resolve, 5)) })

    relay(counter.js, 3)
    relay(counter.js, 3)

    await vi.waitFor(async () => expect(await publishedIds()).toHaveLength(30), { timeout: 15_000, interval: 50 })
    expect([...counter.counts.values()].every((n) => n === 1)).toBe(true)
    expect((await streamMessages(nats.jsm)).map((m) => m.msgId).sort()).toEqual([...ids].sort())
  })

  it('a publish that fails rolls the batch back; the next round publishes it, the stream keeps one copy', async () => {
    const ids = await addEvents(2)
    let failed = false
    const flaky = countingJetStream(nats.js, {
      async before(msgID) {
        if (msgID === ids[1] && !failed) {
          failed = true
          throw new Error('NATS unavailable')
        }
      },
    })

    await expect(publishOutboxBatch(db.pool, flaky.js, 10)).rejects.toThrow('NATS unavailable')
    expect(await publishedIds()).toEqual([])

    await expect(publishOutboxBatch(db.pool, flaky.js, 10)).resolves.toBe(2)
    expect(flaky.counts.get(ids[0]!)).toBe(2)
    expect((await streamMessages(nats.jsm)).map((m) => m.msgId)).toEqual(ids)
  })

  it('published but not marked (the ack is lost): published again, the stream drops the copy', async () => {
    const [id] = await addEvents(1)
    const lostAck = countingJetStream(nats.js, {
      async after() {
        throw new Error('connection lost after the publish')
      },
    })

    await expect(publishOutboxBatch(db.pool, lostAck.js, 10)).rejects.toThrow('connection lost')
    expect(await publishedIds()).toEqual([])
    await expect(publishOutboxBatch(db.pool, nats.js, 10)).resolves.toBe(1)

    expect((await streamMessages(nats.jsm)).map((m) => m.msgId)).toEqual([id])
  })

  it('keeps running after failed rounds and stop() ends it', async () => {
    const [id] = await addEvents(1)
    let failures = 0
    const warn = vi.fn()
    const flaky = countingJetStream(nats.js, {
      async before() {
        if (failures < 2) {
          failures += 1
          throw new Error('NATS unavailable')
        }
      },
    })
    const running = startOutboxRelay({ pool: db.pool, js: flaky.js, intervalMs: 20, maxBackoffMs: 50, log: { ...quietLog, warn } })
    relays.push(running)

    await vi.waitFor(async () => expect(await publishedIds()).toEqual([id]), { timeout: 5_000, interval: 50 })
    expect(warn).toHaveBeenCalledTimes(2)
    await running.stop()
  })
})
