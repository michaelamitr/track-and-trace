import { createPool } from '@tt/db'
import type pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NotificationEvent } from '../domain/notification.js'
import { breached, DEADLINE, delivered, RECIPIENT_ID, registered, SHIPMENT_ID, TRACKING_NUMBER } from '../test-events.js'
import {
  clearTables,
  fakeClock,
  hookedPool,
  notificationRows,
  shipmentRows,
  startTestDatabase,
  type TestDatabase,
} from '../test-support.js'
import { createProcessEvent } from './process-event.js'
import { createCountNotifications, createGetNotifications } from './read-notifications.js'

// Processing of messages on a real notification_db (ADR-0019). The consumer and
// NATS are in flow.int.test.ts.

const DELIVERED_MESSAGE = `Parcel ${TRACKING_NUMBER} was delivered.`
const BREACHED_MESSAGE = `Parcel ${TRACKING_NUMBER} missed its delivery deadline of ${DEADLINE}.`

let db: TestDatabase
/** A second runtime pool: the second instance in the race tests. */
let secondInstancePool: pg.Pool
const clock = fakeClock('2026-10-29T17:00:00Z')

beforeAll(async () => {
  db = await startTestDatabase()
  secondInstancePool = createPool(db.serviceUrl)
})

afterAll(async () => {
  await secondInstancePool?.end()
  await db?.stop()
})

beforeEach(async () => {
  await clearTables(db.owner)
  clock.set('2026-10-29T17:00:00Z')
})

const processOn = (pool: pg.Pool) => createProcessEvent({ pool, clock })

/** Processes the events one after another, as one instance. */
async function run(...events: NotificationEvent[]): Promise<void> {
  for (const event of events) await processOn(db.pool)(event)
}
const getNotifications = (shipmentId = SHIPMENT_ID) => createGetNotifications({ pool: db.pool })(shipmentId)

describe('a known recipient: SENT at once', () => {
  it('parcel.delivered → one DELIVERED notification, SENT with the message, sent_at = created_at', async () => {
    await run(registered())
    const delivery = delivered()

    const result = await processOn(db.pool)(delivery)

    expect(result).toMatchObject({ outcome: 'sent', sent: [{ type: 'DELIVERED', recipientId: RECIPIENT_ID, sourceEventId: delivery.eventId }] })
    expect(await notificationRows(db.pool)).toEqual([
      {
        notification_id: (result as { notificationId: string }).notificationId,
        shipment_id: SHIPMENT_ID,
        type: 'DELIVERED',
        status: 'SENT',
        recipient_id: RECIPIENT_ID,
        tracking_number: TRACKING_NUMBER,
        message: DELIVERED_MESSAGE,
        source_event_id: delivery.eventId,
        effective_deadline: null,
        created_at: new Date('2026-10-29T17:00:00Z'),
        sent_at: new Date('2026-10-29T17:00:00Z'),
      },
    ])
  })

  it('sla.breached → one SLA_BREACHED notification with the effective deadline in its message', async () => {
    await run(registered())
    const breach = breached()

    await expect(processOn(db.pool)(breach)).resolves.toMatchObject({ outcome: 'sent' })

    expect(await notificationRows(db.pool)).toMatchObject([
      {
        type: 'SLA_BREACHED',
        status: 'SENT',
        message: BREACHED_MESSAGE,
        source_event_id: breach.eventId,
        effective_deadline: new Date(DEADLINE),
      },
    ])
  })
})

describe('N1: at most one notification per shipment and type', () => {
  it('a redelivery, a duplicate copy and a second delivery event create no second DELIVERED; the first source stays', async () => {
    await run(registered())
    const delivery = delivered()
    await processOn(db.pool)(delivery)

    // Redelivery of the same message, a copy with another receivedAt, another delivery scan.
    for (const again of [delivery, { ...delivery, receivedAt: '2026-10-29T18:00:00Z' }, delivered('2026-10-29T15:30:00Z')]) {
      await expect(processOn(db.pool)(again)).resolves.toEqual({ outcome: 'exists', type: 'DELIVERED', sent: [] })
    }

    expect(await notificationRows(db.pool)).toMatchObject([{ type: 'DELIVERED', source_event_id: delivery.eventId }])
  })

  it('a second sla.breached (another incident) creates no second SLA_BREACHED; DELIVERED is independent', async () => {
    await run(registered())
    const first = breached()
    await processOn(db.pool)(first)

    await expect(processOn(db.pool)(breached({ effectiveDeadline: '2026-11-01T00:00:00.000Z' }))).resolves.toMatchObject({
      outcome: 'exists',
    })
    await expect(processOn(db.pool)(delivered())).resolves.toMatchObject({ outcome: 'sent' })

    expect((await notificationRows(db.pool)).map((row) => [row.type, row.source_event_id, row.message])).toEqual([
      ['DELIVERED', expect.any(String), DELIVERED_MESSAGE],
      ['SLA_BREACHED', first.eventId, BREACHED_MESSAGE],
    ])
  })

  it('the same holds while the recipient is unknown: a second delivery adds no second pending notification', async () => {
    await run(delivered(), delivered('2026-10-29T15:30:00Z'), registered())

    expect(await notificationRows(db.pool)).toMatchObject([{ type: 'DELIVERED', status: 'SENT' }])
  })
})

describe('N2: waiting for the recipient', () => {
  it('a delivery before the registration is PENDING_RECIPIENT; the registration sends it with its own time', async () => {
    clock.set('2026-10-29T15:00:05Z')
    const delivery = delivered()
    await expect(processOn(db.pool)(delivery)).resolves.toMatchObject({ outcome: 'pending', sent: [] })
    expect(await notificationRows(db.pool)).toMatchObject([
      { status: 'PENDING_RECIPIENT', recipient_id: null, tracking_number: null, message: null, sent_at: null },
    ])

    clock.set('2026-10-29T15:10:00Z')
    const result = await processOn(db.pool)(registered())

    expect(result).toMatchObject({
      outcome: 'registration',
      sent: [{ type: 'DELIVERED', recipientId: RECIPIENT_ID, sourceEventId: delivery.eventId }],
    })
    expect(await notificationRows(db.pool)).toMatchObject([
      {
        status: 'SENT',
        recipient_id: RECIPIENT_ID,
        tracking_number: TRACKING_NUMBER,
        message: DELIVERED_MESSAGE,
        source_event_id: delivery.eventId,
        created_at: new Date('2026-10-29T15:00:05Z'),
        sent_at: new Date('2026-10-29T15:10:00Z'),
      },
    ])
  })

  it('a breach and a delivery before the registration: both sent by it, the breach with its deadline', async () => {
    await run(breached())
    clock.set('2026-10-29T17:00:01Z')
    await run(delivered())

    await expect(processOn(db.pool)(registered())).resolves.toMatchObject({ sent: [{ type: 'SLA_BREACHED' }, { type: 'DELIVERED' }] })

    expect((await notificationRows(db.pool)).map((row) => [row.type, row.status, row.message])).toEqual([
      ['DELIVERED', 'SENT', DELIVERED_MESSAGE],
      ['SLA_BREACHED', 'SENT', BREACHED_MESSAGE],
    ])
  })

  it('a repeated registration changes nothing: the first recipient stays and nothing is sent again', async () => {
    await run(registered(), delivered())
    const before = await notificationRows(db.pool)

    clock.set('2026-10-30T09:00:00Z')
    const again = await processOn(db.pool)(registered({ recipientId: 'CUST-99', trackingNumber: 'PF-0000000000' }))

    expect(again).toEqual({ outcome: 'registration', sent: [] })
    expect(await notificationRows(db.pool)).toEqual(before)
    expect(await shipmentRows(db.pool)).toEqual([{ shipment_id: SHIPMENT_ID, recipient_id: RECIPIENT_ID, tracking_number: TRACKING_NUMBER }])
    // A later breach goes to the first recipient.
    await processOn(db.pool)(breached())
    expect(await notificationRows(db.pool)).toMatchObject([{}, { type: 'SLA_BREACHED', recipient_id: RECIPIENT_ID, message: BREACHED_MESSAGE }])
  })
})

describe('two instances: the row lock per shipment', () => {
  /** Ungranted lock requests: some transaction waits for a lock. pg_locks is readable by every role. */
  async function someoneWaitsForALock(): Promise<boolean> {
    const { rows } = await db.owner.query<{ waiting: number }>('SELECT count(*)::int AS waiting FROM pg_locks WHERE NOT granted')
    return rows[0]!.waiting > 0
  }

  it.each([
    ['the shipment is already known (an earlier breach)', true],
    ['the delivery creates the shipment\'s row', false],
  ])(
    'a registration processed while a delivery of the same shipment is in progress: the notification ends SENT (%s)',
    async (_name, knownBefore) => {
      if (knownBefore) await run(breached())
      // Instance A pauses its delivery after the shipment's upsert, before it inserts the notification.
      let reachedInsert!: () => void
      const atInsert = new Promise<void>((resolve) => (reachedInsert = resolve))
      let release!: () => void
      const released = new Promise<void>((resolve) => (release = resolve))
      const instanceA = processOn(
        hookedPool(db.pool, async (text) => {
          if (text.includes('INSERT INTO notifications')) {
            reachedInsert()
            await released
          }
        }),
      )
      const instanceB = processOn(secondInstancePool)

      const delivering = instanceA(delivered())
      let registering: Promise<unknown> = Promise.resolve()
      let registrationDone = false
      try {
        await atInsert
        registering = instanceB(registered()).finally(() => (registrationDone = true))
        // With the lock the registration waits for A; without it, it would finish first and miss A's notification.
        await vi.waitFor(async () => expect(registrationDone || (await someoneWaitsForALock())).toBe(true), { timeout: 5_000 })
        expect(registrationDone).toBe(false)
      } finally {
        // Never leave A's transaction open for the next test.
        release()
        await Promise.allSettled([delivering, registering])
      }
      await Promise.all([delivering, registering])

      const rows = await notificationRows(db.pool)
      expect(rows.map((row) => [row.type, row.status])).toEqual([
        ['DELIVERED', 'SENT'],
        ...(knownBefore ? [['SLA_BREACHED', 'SENT']] : []),
      ])
    },
  )

  it('many shipments, each delivery and registration processed at the same time by two instances: all SENT', async () => {
    const shipmentIds = Array.from({ length: 20 }, () => crypto.randomUUID())

    await Promise.all(
      shipmentIds.flatMap((shipmentId) => [
        processOn(db.pool)(delivered(undefined, { shipmentId })),
        processOn(secondInstancePool)(registered({ shipmentId })),
      ]),
    )

    const rows = await notificationRows(db.pool)
    expect(rows).toHaveLength(20)
    expect(rows.every((row) => row.status === 'SENT')).toBe(true)
  })
})

describe('reads', () => {
  it('null for an unknown shipment; [] for a known one without notifications; the list oldest first', async () => {
    expect(await getNotifications()).toBeNull()

    await run(registered())
    expect(await getNotifications()).toEqual([])

    clock.set('2026-10-29T16:20:00Z')
    await run(breached())
    clock.set('2026-10-29T18:00:00Z')
    await run(delivered())
    expect((await getNotifications())?.map((n) => [n.type, n.status, n.createdAt])).toEqual([
      ['SLA_BREACHED', 'SENT', new Date('2026-10-29T16:20:00Z')],
      ['DELIVERED', 'SENT', new Date('2026-10-29T18:00:00Z')],
    ])
  })

  it('a shipment known only from a delivery is known: its pending notification is listed', async () => {
    await run(delivered())

    expect(await getNotifications()).toMatchObject([{ type: 'DELIVERED', status: 'PENDING_RECIPIENT', recipientId: null, message: null }])
  })

  it('counts notifications by status', async () => {
    const other = crypto.randomUUID()
    await run(registered(), delivered(), breached(), delivered(undefined, { shipmentId: other }))

    await expect(createCountNotifications({ pool: db.pool })()).resolves.toEqual({ sent: 2, pendingRecipient: 1 })
  })
})
