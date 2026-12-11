import { randomUUID } from 'node:crypto'
import { jetstream } from '@nats-io/jetstream'
import type { LogisticsEvent } from '@tt/contracts'
import { consumeEvents, LOGISTICS_STREAM, resetConsumer, setupNats, type ConsumeHandle, type EventHandler } from '@tt/messaging'
import { startNats, streamMessages, type TestNats } from '@tt/messaging/testing'
import type { FastifyInstance } from 'fastify'
import type pg from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createListQuarantine } from './application/quarantine.js'
import { createCountNotifications, createGetNotifications } from './application/read-notifications.js'
import { notificationConsumeOptions } from './consumer.js'
import { createHealthChecks } from './health.js'
import { buildApp } from './http/app.js'
import { createGetMetrics } from './metrics.js'
import { breached, delivered, registered, SHIPMENT_ID } from './test-events.js'
import {
  adminShutdown,
  clearTables,
  fakeClock,
  hookedPool,
  memoryLog,
  notificationRows,
  publish,
  quarantinedEvents,
  startTestDatabase,
  TEST_TIMING,
  waitUntilAcked,
  type TestDatabase,
} from './test-support.js'

// The consumer "notification" with real NATS and Postgres, in this process (ADR-0019, AC-02, AC-08).

let db: TestDatabase
let nats: TestNats
const running: Array<() => Promise<void>> = []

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
  for (const stop of running.splice(0).reverse()) await stop()
})

type Instance = { log: ReturnType<typeof memoryLog>; stop(): Promise<void> }

/** One Notification instance as main.ts wires it, without HTTP. `wrap` decorates the handler. */
async function startInstance(options: { wrap?: (handler: EventHandler) => EventHandler; pool?: pg.Pool } = {}): Promise<Instance> {
  const log = memoryLog()
  const consumeOptions = notificationConsumeOptions({
    pool: options.pool ?? db.pool,
    log: log.log,
    clock: fakeClock('2026-10-29T17:00:00Z'),
    timing: TEST_TIMING,
  })
  if (options.wrap) consumeOptions.handler = options.wrap(consumeOptions.handler)
  const consumer: ConsumeHandle = await consumeEvents(jetstream(nats.nc), 'notification', consumeOptions)
  let stopped = false
  const stop = async () => {
    if (stopped) return
    stopped = true
    await consumer.stop()
  }
  running.push(stop)
  return { log, stop }
}

const handled = (instance: Instance) =>
  instance.log.lines.filter((line) => line.msg === 'event handled').map((line) => [line.eventType, line.outcome])

describe('AC-08: exactly one notification for a missed deadline', () => {
  it('one SLA_BREACHED, sent once, also after a redelivered copy and a restart', async () => {
    const breach = breached()
    const first = await startInstance()
    await publish(nats, registered(), breach, breach)
    await waitUntilAcked(nats)

    await first.stop()
    const second = await startInstance()
    await publish(nats, { ...breach, receivedAt: '2026-10-29T16:20:00Z' })
    await waitUntilAcked(nats)

    expect(await notificationRows(db.pool)).toMatchObject([{ type: 'SLA_BREACHED', status: 'SENT', source_event_id: breach.eventId }])
    expect([...first.log.sent(), ...second.log.sent()]).toMatchObject([
      { service: 'notification', type: 'SLA_BREACHED', shipmentId: SHIPMENT_ID, recipientId: 'CUST-42', sourceEventId: breach.eventId },
    ])
    expect(handled(second)).toEqual([['sla.breached', 'exists']])
  })
})

describe('AC-02: no duplicate action', () => {
  it('a duplicate delivery copy and a second delivery event give one DELIVERED and one "notification sent"', async () => {
    const instance = await startInstance()
    const delivery = delivered()
    await publish(nats, registered(), delivery, { ...delivery, receivedAt: '2026-10-29T15:05:00Z' }, delivered('2026-10-29T15:20:00Z'))
    await waitUntilAcked(nats)

    expect(await notificationRows(db.pool)).toMatchObject([{ type: 'DELIVERED', source_event_id: delivery.eventId }])
    expect(instance.log.sent()).toHaveLength(1)
    expect(handled(instance)).toEqual([
      ['shipment.registered', 'registration'],
      ['parcel.delivered', 'sent'],
      ['parcel.delivered', 'exists'],
      ['parcel.delivered', 'exists'],
    ])
    expect(instance.log.lines.filter((line) => line.msg === 'notification of this type exists, skipped')).toHaveLength(2)
  })
})

describe('failures (ADR-0015)', () => {
  it('between the commit and the ack: the message is redelivered, no second notification and no second log line', async () => {
    let failedOnce = false
    const deliveries: number[] = []
    const instance = await startInstance({
      wrap: (handler) => async (event, metadata) => {
        await handler(event, metadata)
        if (event.eventType !== 'parcel.delivered') return
        deliveries.push(metadata.deliveryCount)
        if (!failedOnce) {
          failedOnce = true
          // Committed and logged, but the process "dies" before the ack: a permanent error → nak, redelivery.
          throw new Error('crash after the commit')
        }
      },
    })
    await publish(nats, registered(), delivered())
    await waitUntilAcked(nats)

    expect(deliveries).toEqual([1, 2])
    expect(handled(instance)).toEqual([
      ['shipment.registered', 'registration'],
      ['parcel.delivered', 'sent'],
      ['parcel.delivered', 'exists'],
    ])
    expect(await notificationRows(db.pool)).toHaveLength(1)
    expect(instance.log.sent()).toHaveLength(1)
  })

  it('a failed commit sends nothing: no log line until the retry commits, then exactly one', async () => {
    // The first transaction that writes a notification fails at its COMMIT (rolled back), as if
    // the connection was lost; the consumer retries the message (transient).
    let commitsToFail = 1
    let writing = false
    const sentWhenCommitFailed: number[] = []
    const instance = await startInstance({
      pool: hookedPool(db.pool, (text) => {
        if (text.includes('INSERT INTO notifications')) writing = true
        if (text === 'COMMIT' && writing) {
          writing = false
          if (commitsToFail > 0) {
            commitsToFail -= 1
            sentWhenCommitFailed.push(instance.log.sent().length)
            throw adminShutdown()
          }
        }
      }),
    })
    await publish(nats, registered(), delivered())
    await waitUntilAcked(nats)

    expect(sentWhenCommitFailed).toEqual([0])

    expect(instance.log.lines.some((line) => line.msg === 'transient error, retrying the message')).toBe(true)
    expect(await notificationRows(db.pool)).toMatchObject([{ status: 'SENT' }])
    expect(instance.log.sent()).toHaveLength(1)
  })

  it('an invalid message is quarantined, acked and listed by GET /quarantine', async () => {
    await startInstance()
    await nats.js.publish('logistics.sla.breached.v1', '{not json')
    await waitUntilAcked(nats)

    expect(await quarantinedEvents(db.pool)).toMatchObject([{ reason: 'INVALID', subject: 'logistics.sla.breached.v1' }])
    const res = await (await buildNotificationApp()).inject({ method: 'GET', url: '/quarantine' })
    expect(res.json().messages).toMatchObject([{ reason: 'INVALID', rawMessage: '{not json' }])
  })
})

describe('N3: the whole history on the first start', () => {
  const history = (): { events: LogisticsEvent[]; shipmentIds: string[] } => {
    const shipmentIds = Array.from({ length: 5 }, () => randomUUID())
    const late = randomUUID()
    return {
      shipmentIds: [...shipmentIds, late],
      events: [
        ...shipmentIds.flatMap((shipmentId) => [registered({ shipmentId }), delivered(undefined, { shipmentId })]),
        // Breach and delivery before the registration.
        breached({ shipmentId: late }),
        delivered(undefined, { shipmentId: late }),
        registered({ shipmentId: late }),
      ],
    }
  }

  it('every notification of the stream\'s history is sent on the first start', async () => {
    const { events } = history()
    await publish(nats, ...events)

    const instance = await startInstance()
    await waitUntilAcked(nats)

    const rows = await notificationRows(db.pool)
    expect(rows).toHaveLength(7)
    expect(rows.every((row) => row.status === 'SENT')).toBe(true)
    expect(instance.log.sent()).toHaveLength(7)
  })

  it('a Tracking-style replay changes nothing here: the stream gets no message and this consumer no delivery', async () => {
    const { events } = history()
    await publish(nats, ...events)
    const instance = await startInstance()
    await waitUntilAcked(nats)
    const rowsBefore = await notificationRows(db.pool)
    const linesBefore = instance.log.lines.length
    const streamBefore = (await nats.jsm.streams.info(LOGISTICS_STREAM.name)).state.messages
    const consumerBefore = await nats.jsm.consumers.info(LOGISTICS_STREAM.name, 'notification')

    // What pnpm tracking:rebuild does with NATS (ADR-0017): recreate "tracking" and read the stream again.
    await resetConsumer(nats.jsm, 'tracking')
    const replayed: number[] = []
    const tracking = await consumeEvents(jetstream(nats.nc), 'tracking', {
      handler: async (_event, metadata) => {
        replayed.push(metadata.streamSequence)
      },
      isTransient: () => false,
      quarantine: async () => {},
      log: { info() {}, warn() {}, error() {} },
      timing: TEST_TIMING,
    })
    running.push(() => tracking.stop())
    await waitUntilAcked(nats, 'tracking')
    await new Promise((resolve) => setTimeout(resolve, 300))

    // Tracking's filter: every registration and delivery of the history, no sla.breached.
    expect(replayed).toHaveLength(events.filter((event) => event.eventType !== 'sla.breached').length)
    expect((await nats.jsm.streams.info(LOGISTICS_STREAM.name)).state.messages).toBe(streamBefore)
    const consumerAfter = await nats.jsm.consumers.info(LOGISTICS_STREAM.name, 'notification')
    expect(consumerAfter.delivered).toEqual(consumerBefore.delivered)
    expect(consumerAfter.num_redelivered).toBe(0)
    expect(consumerAfter.num_pending).toBe(0)
    expect(instance.log.lines.length).toBe(linesBefore)
    expect(await notificationRows(db.pool)).toEqual(rowsBefore)
  })
})

describe('HTTP on the real database', () => {
  it('GET /notifications/:id: 404 unknown; [] once registered; the list; GET /metrics counts', async () => {
    await startInstance()
    const app = await buildNotificationApp()
    const list = () => app.inject({ method: 'GET', url: `/notifications/${SHIPMENT_ID}` })

    expect((await list()).statusCode).toBe(404)

    await publish(nats, registered())
    await waitUntilAcked(nats)
    expect((await list()).json()).toEqual({ shipmentId: SHIPMENT_ID, notifications: [] })

    const breach = breached()
    await publish(nats, breach, delivered(undefined, { shipmentId: randomUUID() }))
    await waitUntilAcked(nats)
    expect((await list()).json()).toEqual({
      shipmentId: SHIPMENT_ID,
      notifications: [
        {
          notificationId: expect.any(String),
          type: 'SLA_BREACHED',
          status: 'SENT',
          recipientId: 'CUST-42',
          trackingNumber: 'PF-4821093375',
          message: 'Parcel PF-4821093375 missed its delivery deadline of 2026-10-29T16:15:00.000Z.',
          sourceEventId: breach.eventId,
          createdAt: '2026-10-29T17:00:00.000Z',
          sentAt: '2026-10-29T17:00:00.000Z',
        },
      ],
    })

    const metrics = await app.inject({ method: 'GET', url: '/metrics' })
    expect(metrics.json()).toEqual({
      consumer: { name: 'notification', pending: 0, ackPending: 0, redelivered: 0 },
      notifications: { sent: 1, pendingRecipient: 1 },
    })
  })
})

async function buildNotificationApp(): Promise<FastifyInstance> {
  const app = await buildApp({
    getNotifications: createGetNotifications({ pool: db.pool }),
    listQuarantine: createListQuarantine({ pool: db.pool }),
    getMetrics: createGetMetrics({ countNotifications: createCountNotifications({ pool: db.pool }), nc: () => nats.nc }),
    checks: createHealthChecks({ pool: db.pool, nc: () => nats.nc }),
    logger: false,
  })
  running.push(() => app.close())
  return app
}
