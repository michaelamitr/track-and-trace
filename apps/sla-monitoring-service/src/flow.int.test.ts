import { randomUUID } from 'node:crypto'
import { jetstream, type JetStreamClient } from '@nats-io/jetstream'
import type { LogisticsEvent } from '@tt/contracts'
import { consumeEvents, LOGISTICS_STREAM, setupNats, type ConsumeHandle, type EventHandler } from '@tt/messaging'
import { startNats, type TestNats } from '@tt/messaging/testing'
import { startOutboxRelay, type OutboxRelay } from '@tt/outbox'
import type { FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createListQuarantine } from './application/quarantine.js'
import { createCountIncidents, createGetSla } from './application/read-sla.js'
import { CatchUpGate, watchConnection } from './catch-up.js'
import { slaConsumeOptions } from './consumer.js'
import { createHealthChecks } from './health.js'
import { buildApp } from './http/app.js'
import { createGetMetrics } from './metrics.js'
import { createDeadlineScheduler, type DeadlineScheduler } from './scheduler.js'
import { delivered, registered, SHIPMENT_ID } from './test-events.js'
import {
  breachedMessages,
  clearTables,
  fakeClock,
  incidentRows,
  memoryLog,
  outboxRows,
  publish,
  quarantinedEvents,
  startTestDatabase,
  TEST_TIMING,
  waitUntilAcked,
  type TestDatabase,
} from './test-support.js'

// The consumer, the scheduler and the outbox relay together, in this process,
// with real NATS and Postgres and a fake clock (ADR-0018, AC-08, AC-09).

const GRACE_MS = 15 * 60_000
const EXPECTED = '2026-10-29T16:00:00Z'
/** Long after every deadline in this file. */
const NOW = '2026-11-30T09:00:00Z'

let db: TestDatabase
let nats: TestNats
const running: Array<() => Promise<void>> = []

beforeAll(async () => {
  ;[db, nats] = await Promise.all([startTestDatabase(), startNats({ restartable: true })])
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
  for (const stop of running.splice(0).reverse()) await stop()
})

type Instance = {
  gate: CatchUpGate
  scheduler: DeadlineScheduler
  log: ReturnType<typeof memoryLog>
  /** Stops the consumer and the relay, as a shutdown does. */
  stop(): Promise<void>
}

/**
 * One SLA instance as main.ts wires it, without HTTP and without the timer of
 * the scheduler: tests call scheduler.runOnce(). `wrap` decorates the handler.
 */
async function startInstance(
  options: { wrap?: (handler: EventHandler, scheduler: DeadlineScheduler) => EventHandler; relayJs?: JetStreamClient } = {},
): Promise<Instance> {
  const clock = fakeClock(NOW)
  const log = memoryLog()
  const gate = new CatchUpGate()
  const scheduler = createDeadlineScheduler({ pool: db.pool, clock, isCaughtUp: () => gate.caughtUp, log: log.log })
  const consumeOptions = slaConsumeOptions({ pool: db.pool, log: log.log, gate, gracePeriodMs: GRACE_MS, clock, timing: TEST_TIMING })
  if (options.wrap) consumeOptions.handler = options.wrap(consumeOptions.handler, scheduler)
  const consumer: ConsumeHandle = await consumeEvents(jetstream(nats.nc), 'sla-monitoring', consumeOptions)
  const relay: OutboxRelay = startOutboxRelay({
    pool: db.pool,
    js: options.relayJs ?? jetstream(nats.nc),
    intervalMs: 20,
    maxBackoffMs: 100,
    log: log.log,
  })
  watchConnection(nats.nc, gate)
  let stopped = false
  const stop = async () => {
    if (stopped) return
    stopped = true
    await consumer.stop()
    await relay.stop()
  }
  running.push(stop)
  return { gate, scheduler, log, stop }
}

async function caughtUp(instance: Instance): Promise<void> {
  await waitUntilAcked(nats)
  await vi.waitFor(() => expect(instance.gate.caughtUp).toBe(true), { timeout: 5_000 })
}

async function allPublished(): Promise<void> {
  await vi.waitFor(async () => expect((await outboxRows(db.pool)).every((row) => row.published_at !== null)).toBe(true), {
    timeout: 5_000,
    interval: 50,
  })
}

/** The one sla.breached in the stream: msgID = eventId = the outbox row's eventId; the incident's id. */
async function expectOneBreach(reason: string) {
  const [incident, ...moreIncidents] = await incidentRows(db.pool)
  expect(moreIncidents).toEqual([])
  expect(incident).toMatchObject({ reason })
  const outbox = await outboxRows(db.pool)
  expect(outbox).toHaveLength(1)
  const messages = await breachedMessages(nats)
  expect(messages.map((m) => ({ msgId: m.msgId, eventId: m.event.eventId, incidentId: (m.event.data as { incidentId: string }).incidentId }))).toEqual([
    { msgId: outbox[0].event_id, eventId: outbox[0].event_id, incidentId: incident.incident_id },
  ])
}

describe('AC-08: SLA deadline missed', () => {
  it('a registration with a past deadline gives exactly one incident and one sla.breached, also after a redelivery and a restart', async () => {
    const registration = registered(EXPECTED)
    const first = await startInstance()
    await publish(nats, registration)
    await caughtUp(first)

    await expect(first.scheduler.runOnce()).resolves.toMatchObject({ opened: 1 })
    await allPublished()
    await expectOneBreach('NOT_DELIVERED_IN_TIME')

    // A redelivered copy of the registration, then another round.
    await publish(nats, registration)
    await caughtUp(first)
    await expect(first.scheduler.runOnce()).resolves.toMatchObject({ opened: 0 })

    // A restart: a new instance on the same database and consumer.
    await first.stop()
    const second = await startInstance()
    await publish(nats, { ...registration, receivedAt: '2026-10-28T08:05:00Z' })
    await caughtUp(second)
    await expect(second.scheduler.runOnce()).resolves.toMatchObject({ opened: 0 })
    await new Promise((resolve) => setTimeout(resolve, 200))

    await expectOneBreach('NOT_DELIVERED_IN_TIME')
  })

  it('a late delivery gives one DELIVERED_LATE incident and one sla.breached, also when delivered twice', async () => {
    const instance = await startInstance()
    const delivery = delivered('2026-10-29T18:00:00Z')
    await publish(nats, registered(EXPECTED), delivery, delivery)
    await caughtUp(instance)
    await instance.scheduler.runOnce()
    await allPublished()

    await expectOneBreach('DELIVERED_LATE')
    expect((await breachedMessages(nats))[0]!.event).toMatchObject({ causationId: delivery.eventId, correlationId: SHIPMENT_ID })
  })
})

describe('AC-09: on-time delivery', () => {
  it('MET, no incident and no sla.breached, also after rounds long after the deadline', async () => {
    const instance = await startInstance()
    await publish(nats, registered(EXPECTED), delivered('2026-10-29T16:14:59Z'))
    await caughtUp(instance)

    await instance.scheduler.runOnce()
    await instance.scheduler.runOnce()
    await new Promise((resolve) => setTimeout(resolve, 200))

    expect(await incidentRows(db.pool)).toEqual([])
    expect(await outboxRows(db.pool)).toEqual([])
    expect(await breachedMessages(nats)).toEqual([])
    const app = await buildSlaApp()
    expect((await app.inject({ method: 'GET', url: `/sla/${SHIPMENT_ID}` })).json()).toMatchObject({ status: 'MET', incident: null })
  })
})

describe('failures (ADR-0015)', () => {
  it('between the commit and the ack: the message is redelivered, nothing is duplicated', async () => {
    let failedOnce = false
    const deliveries: number[] = []
    const instance = await startInstance({
      wrap: (handler) => async (event, metadata) => {
        await handler(event, metadata)
        if (event.eventType !== 'parcel.delivered') return
        deliveries.push(metadata.deliveryCount)
        if (!failedOnce) {
          failedOnce = true
          // Committed, but the process "dies" before the ack: a permanent error → nak, redelivery.
          throw new Error('crash after the commit')
        }
      },
    })
    await publish(nats, registered(EXPECTED), delivered('2026-10-29T18:00:00Z'))
    await caughtUp(instance)
    await allPublished()

    expect(deliveries).toEqual([1, 2])
    expect(instance.log.lines.filter((line) => line.msg === 'event handled').map((line) => [line.result, line.incident])).toEqual([
      ['stored', null],
      ['stored', 'opened'],
      ['unchanged', null],
    ])
    await expectOneBreach('DELIVERED_LATE')
  })

  it('between the incident write and the publish: the event waits in the outbox and is published once', async () => {
    let natsDown = true
    const relayJs = new Proxy(jetstream(nats.nc), {
      get(target, prop, receiver) {
        if (prop !== 'publish') return Reflect.get(target, prop, receiver)
        return async (...args: Parameters<JetStreamClient['publish']>) => {
          if (natsDown) throw new Error('NATS unavailable')
          return target.publish(...args)
        }
      },
    })
    const instance = await startInstance({ relayJs })
    await publish(nats, registered(EXPECTED))
    await caughtUp(instance)
    await instance.scheduler.runOnce()

    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(await incidentRows(db.pool)).toHaveLength(1)
    expect(await outboxRows(db.pool)).toMatchObject([{ published_at: null }])
    expect(await breachedMessages(nats)).toEqual([])

    natsDown = false
    await allPublished()
    await expectOneBreach('NOT_DELIVERED_IN_TIME')
  })

  it('published, but the outbox row is not marked (the ack is lost): published again, the stream keeps one copy', async () => {
    let lostAcks = 2
    const relayJs = new Proxy(jetstream(nats.nc), {
      get(target, prop, receiver) {
        if (prop !== 'publish') return Reflect.get(target, prop, receiver)
        return async (...args: Parameters<JetStreamClient['publish']>) => {
          const ack = await target.publish(...args)
          if (lostAcks > 0) {
            lostAcks -= 1
            throw new Error('connection lost after the publish')
          }
          return ack
        }
      },
    })
    const instance = await startInstance({ relayJs })
    await publish(nats, registered(EXPECTED))
    await caughtUp(instance)
    await instance.scheduler.runOnce()
    await allPublished()

    expect(lostAcks).toBe(0)
    await expectOneBreach('NOT_DELIVERED_IN_TIME')
  })

  it('an invalid message is quarantined, acked and listed by GET /quarantine', async () => {
    const instance = await startInstance()
    await nats.js.publish('logistics.parcel.delivered.v1', '{not json')
    await caughtUp(instance)

    expect(await quarantinedEvents(db.pool)).toMatchObject([{ reason: 'INVALID', subject: 'logistics.parcel.delivered.v1' }])
    const app = await buildSlaApp()
    const res = await app.inject({ method: 'GET', url: '/quarantine' })
    expect(res.json().messages).toMatchObject([{ reason: 'INVALID', rawMessage: '{not json' }])
  })
})

describe('the whole history on the first start (S2, S6)', () => {
  it('a backlog of on-time deliveries with passed deadlines gives no false incident; a missing delivery gives one', async () => {
    const onTime = Array.from({ length: 15 }, () => randomUUID())
    const missing = randomUUID()
    const events: LogisticsEvent[] = [
      ...onTime.map((shipmentId) => registered(EXPECTED, { shipmentId })),
      registered(EXPECTED, { shipmentId: missing }),
      // The deliveries come after all registrations: while they wait, every deadline has passed.
      ...onTime.map((shipmentId) => delivered('2026-10-29T16:10:00Z', { shipmentId })),
    ]
    await publish(nats, ...events)

    const rounds: unknown[] = []
    const instance = await startInstance({
      // A round after every message, as if the timer fired while the backlog is processed.
      wrap: (handler, scheduler) => async (event, metadata) => {
        await handler(event, metadata)
        rounds.push(await scheduler.runOnce())
      },
    })
    await caughtUp(instance)

    expect(rounds).toHaveLength(events.length)
    expect(rounds.every((round) => (round as { skipped: boolean }).skipped)).toBe(true)
    expect(instance.log.lines.filter((line) => line.msg === 'deadline check skipped: consumer not caught up')).toHaveLength(
      events.length,
    )
    expect(await incidentRows(db.pool)).toEqual([])

    await expect(instance.scheduler.runOnce()).resolves.toEqual({ skipped: false, due: 1, opened: 1 })
    await allPublished()
    expect((await incidentRows(db.pool)).map((row) => row.shipment_id)).toEqual([missing])
    expect(await breachedMessages(nats)).toHaveLength(1)
  })

  it('a disconnect from NATS closes the gate; after the reconnect the consumer must be idle again', async () => {
    const instance = await startInstance()
    await caughtUp(instance)

    await nats.stopServer()
    try {
      await vi.waitFor(() => expect(instance.gate.caughtUp).toBe(false), { timeout: 5_000 })
      await expect(instance.scheduler.runOnce()).resolves.toEqual({ skipped: true })
    } finally {
      await nats.startServer()
    }
    await vi.waitFor(() => expect(instance.gate.caughtUp).toBe(true), { timeout: 20_000 })
  }, 40_000)
})

describe('HTTP on the real database', () => {
  it('GET /sla/:id: 404 until registered; PENDING past the deadline until the round, then BREACHED; GET /metrics counts', async () => {
    const instance = await startInstance()
    const app = await buildSlaApp()
    const sla = () => app.inject({ method: 'GET', url: `/sla/${SHIPMENT_ID}` })

    await publish(nats, delivered('2026-10-29T16:20:00Z', { shipmentId: randomUUID() }))
    expect((await sla()).statusCode).toBe(404)

    await publish(nats, registered(EXPECTED))
    await caughtUp(instance)
    expect((await sla()).json()).toMatchObject({
      status: 'PENDING',
      expectedDeliveryAt: '2026-10-29T16:00:00.000Z',
      effectiveDeadline: '2026-10-29T16:15:00.000Z',
      deliveredAt: null,
      incident: null,
    })

    await instance.scheduler.runOnce()
    expect((await sla()).json()).toMatchObject({ status: 'BREACHED', incident: { reason: 'NOT_DELIVERED_IN_TIME', status: 'OPEN' } })

    await publish(nats, delivered('2026-10-29T16:14:00Z'))
    await caughtUp(instance)
    expect((await sla()).json()).toMatchObject({
      status: 'RESOLVED',
      deliveredAt: '2026-10-29T16:14:00.000Z',
      incident: { status: 'RESOLVED', resolution: 'DELIVERED_ON_TIME_LATE_DATA' },
    })

    const metrics = await app.inject({ method: 'GET', url: '/metrics' })
    expect(metrics.json()).toEqual({
      consumer: { name: 'sla-monitoring', pending: 0, ackPending: 0, redelivered: 0 },
      incidents: { open: 0, resolved: 1 },
    })
  })
})

async function buildSlaApp(): Promise<FastifyInstance> {
  const app = await buildApp({
    getSla: createGetSla({ pool: db.pool }),
    listQuarantine: createListQuarantine({ pool: db.pool }),
    getMetrics: createGetMetrics({ countIncidents: createCountIncidents({ pool: db.pool }), nc: () => nats.nc }),
    checks: createHealthChecks({ pool: db.pool, nc: () => nats.nc }),
    logger: false,
  })
  running.push(() => app.close())
  return app
}
