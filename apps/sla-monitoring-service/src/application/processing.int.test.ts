import { withTransaction } from '@tt/db'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createDeadlineScheduler } from '../scheduler.js'
import { delivered, registered, SHIPMENT_ID } from '../test-events.js'
import { clearTables, fakeClock, incidentRows, outboxRows, startTestDatabase, type TestDatabase } from '../test-support.js'
import { applySlaDecision } from './apply-decision.js'
import { createProcessEvent } from './process-event.js'
import { createGetSla } from './read-sla.js'

// Processing of messages and the scheduler on a real sla_db, with a fake clock
// (ADR-0018). The consumer and NATS are in flow.int.test.ts.

const GRACE_MS = 15 * 60_000
const EXPECTED = '2026-10-29T16:00:00Z'
const DEADLINE = new Date('2026-10-29T16:15:00Z')

let db: TestDatabase
const clock = fakeClock('2026-10-30T09:00:00Z')
const quietLog = { debug() {}, info() {}, warn() {} }

beforeAll(async () => {
  db = await startTestDatabase()
})

afterAll(async () => {
  await db?.stop()
})

beforeEach(async () => {
  await clearTables(db.owner)
  clock.set('2026-10-30T09:00:00Z')
})

const process = (graceMs = GRACE_MS) => createProcessEvent({ pool: db.pool, gracePeriodMs: graceMs, clock })
const getSla = () => createGetSla({ pool: db.pool })(SHIPMENT_ID)
const scheduler = (isCaughtUp = () => true) => createDeadlineScheduler({ pool: db.pool, clock, isCaughtUp, log: quietLog })

async function outboxEvents() {
  return (await outboxRows(db.pool)).map((row) => row.payload)
}

describe('processing (ADR-0018)', () => {
  it('stores the registration with the deadline of the grace period at that time; a repeat changes nothing', async () => {
    await expect(process()(registered(EXPECTED))).resolves.toEqual({ result: 'stored', incident: null, incidentId: null })
    // Another grace period later, another expectedDeliveryAt in a copy: the stored values stay.
    await expect(process(0)(registered('2026-11-30T16:00:00Z'))).resolves.toMatchObject({ result: 'unchanged' })

    expect((await getSla())?.shipment).toMatchObject({ expectedDeliveryAt: new Date(EXPECTED), effectiveDeadline: DEADLINE })
  })

  it('on time (AC-09): MET, no incident, no event', async () => {
    await process()(registered(EXPECTED))
    await process()(delivered('2026-10-29T16:15:00Z'))

    expect(await incidentRows(db.pool)).toEqual([])
    expect(await outboxRows(db.pool)).toEqual([])
    await scheduler().runOnce()
    expect(await incidentRows(db.pool)).toEqual([])
  })

  it('late: one DELIVERED_LATE incident and one sla.breached with causationId = the delivery', async () => {
    clock.set('2026-10-29T18:00:05.250Z')
    await process()(registered(EXPECTED))
    const delivery = delivered('2026-10-29T18:00:00Z')

    const result = await process()(delivery)

    expect(result).toMatchObject({ result: 'stored', incident: 'opened' })
    const [incident] = await incidentRows(db.pool)
    expect(incident).toMatchObject({
      incident_id: result.incidentId,
      reason: 'DELIVERED_LATE',
      status: 'OPEN',
      delivered_at: new Date('2026-10-29T18:00:00Z'),
      detected_at: new Date('2026-10-29T18:00:05.250Z'),
      effective_deadline: DEADLINE,
    })
    expect(await outboxEvents()).toEqual([
      expect.objectContaining({
        eventType: 'sla.breached',
        occurredAt: '2026-10-29T18:00:05.250Z',
        correlationId: SHIPMENT_ID,
        causationId: delivery.eventId,
        producer: 'sla-monitoring',
        data: {
          incidentId: result.incidentId,
          expectedDeliveryAt: '2026-10-29T16:00:00.000Z',
          effectiveDeadline: '2026-10-29T16:15:00.000Z',
          reason: 'DELIVERED_LATE',
          deliveredAt: '2026-10-29T18:00:00.000Z',
        },
      }),
    ])
  })

  it('compares the delivery occurredAt with the deadline, never receivedAt', async () => {
    await process()(registered(EXPECTED))
    // Happened on time, reached the system a day later (a scanner that was offline).
    await process()(delivered('2026-10-29T16:10:00Z', { receivedAt: '2026-10-30T08:00:00Z' }))

    expect(await incidentRows(db.pool)).toEqual([])
    expect(await outboxRows(db.pool)).toEqual([])
  })

  it('delivery before registration: stored, evaluated when the registration arrives (late)', async () => {
    const delivery = delivered('2026-10-29T18:00:00Z')
    await expect(process()(delivery)).resolves.toEqual({ result: 'stored', incident: null, incidentId: null })
    expect(await getSla()).toBeNull()
    // Not registered: the scheduler does not see it either.
    await scheduler().runOnce()
    expect(await incidentRows(db.pool)).toEqual([])

    await expect(process()(registered(EXPECTED))).resolves.toMatchObject({ incident: 'opened' })

    expect(await incidentRows(db.pool)).toMatchObject([{ reason: 'DELIVERED_LATE' }])
    expect(await outboxEvents()).toMatchObject([{ causationId: delivery.eventId }])
  })

  it('delivery before registration, on time: MET without an incident', async () => {
    await process()(delivered('2026-10-29T15:00:00Z'))
    await process()(registered(EXPECTED))

    expect(await incidentRows(db.pool)).toEqual([])
  })

  it('duplicates: the same delivery and registration again change nothing and publish nothing more', async () => {
    const registration = registered(EXPECTED)
    const delivery = delivered('2026-10-29T18:00:00Z')
    await process()(registration)
    await process()(delivery)

    await expect(process()(delivery)).resolves.toMatchObject({ result: 'unchanged', incident: null })
    await expect(process()(registration)).resolves.toMatchObject({ result: 'unchanged', incident: null })

    expect(await incidentRows(db.pool)).toHaveLength(1)
    expect(await outboxRows(db.pool)).toHaveLength(1)
  })

  it('the earliest delivery counts (R4): a later one changes nothing', async () => {
    await process()(registered(EXPECTED))
    await process()(delivered('2026-10-29T16:00:00Z'))
    await expect(process()(delivered('2026-10-29T18:00:00Z'))).resolves.toMatchObject({ result: 'unchanged', incident: null })

    expect(await incidentRows(db.pool)).toEqual([])
    expect((await getSla())?.shipment.deliveredAt).toEqual(new Date('2026-10-29T16:00:00Z'))
  })

  it('an earlier on-time delivery resolves a DELIVERED_LATE incident, without an event', async () => {
    await process()(registered(EXPECTED))
    await process()(delivered('2026-10-29T18:00:00Z'))
    clock.set('2026-10-30T10:00:00Z')

    await expect(process()(delivered('2026-10-29T16:05:00Z'))).resolves.toMatchObject({ incident: 'resolved' })

    expect(await incidentRows(db.pool)).toMatchObject([
      {
        reason: 'DELIVERED_LATE',
        status: 'RESOLVED',
        delivered_at: new Date('2026-10-29T16:05:00Z'),
        resolved_at: new Date('2026-10-30T10:00:00Z'),
        resolution: 'DELIVERED_ON_TIME_LATE_DATA',
      },
    ])
    expect(await outboxRows(db.pool)).toHaveLength(1)
  })
})

describe('deadline scheduler with a fake clock', () => {
  it('deadline not passed: nothing', async () => {
    await process()(registered(EXPECTED))
    clock.set('2026-10-29T16:15:00Z')

    await expect(scheduler().runOnce()).resolves.toEqual({ skipped: false, due: 0, opened: 0 })
    expect(await incidentRows(db.pool)).toEqual([])
  })

  it('deadline passed: one NOT_DELIVERED_IN_TIME incident and one outbox row; the next round adds nothing', async () => {
    await process()(registered(EXPECTED))
    clock.set('2026-10-29T16:15:00.001Z')

    await expect(scheduler().runOnce()).resolves.toEqual({ skipped: false, due: 1, opened: 1 })
    await expect(scheduler().runOnce()).resolves.toEqual({ skipped: false, due: 0, opened: 0 })

    const [incident] = await incidentRows(db.pool)
    expect(incident).toMatchObject({ reason: 'NOT_DELIVERED_IN_TIME', status: 'OPEN', delivered_at: null })
    expect(await outboxEvents()).toEqual([
      expect.objectContaining({
        occurredAt: '2026-10-29T16:15:00.001Z',
        causationId: null,
        data: expect.objectContaining({ incidentId: incident.incident_id, reason: 'NOT_DELIVERED_IN_TIME', deliveredAt: null }),
      }),
    ])
    expect((await getSla())?.incident?.status).toBe('OPEN')
  })

  it('skipped while the consumer has not caught up', async () => {
    await process()(registered(EXPECTED))

    await expect(scheduler(() => false).runOnce()).resolves.toEqual({ skipped: true })
    expect(await incidentRows(db.pool)).toEqual([])
  })

  it('two concurrent rounds open one incident and write one outbox row', async () => {
    for (let i = 0; i < 20; i++) {
      await process()(registered(EXPECTED, { shipmentId: crypto.randomUUID() }))
    }

    const rounds = await Promise.all([scheduler().runOnce(), scheduler().runOnce(), scheduler().runOnce()])

    expect(rounds.reduce((sum, round) => sum + (round.skipped ? 0 : round.opened), 0)).toBe(20)
    expect(await incidentRows(db.pool)).toHaveLength(20)
    expect(await outboxRows(db.pool)).toHaveLength(20)
  })

  it('a writer with an outdated view opens no second incident and writes no outbox row (UNIQUE shipment_id)', async () => {
    await process()(registered(EXPECTED))
    await scheduler().runOnce()
    const stale = { shipment: (await getSla())!.shipment, incident: null }

    const applied = await withTransaction(db.pool, (client) =>
      applySlaDecision(client, stale, { action: 'open_incident', reason: 'NOT_DELIVERED_IN_TIME' }, clock.now()),
    )

    expect(applied.change).toBeNull()
    expect(await incidentRows(db.pool)).toHaveLength(1)
    expect(await outboxRows(db.pool)).toHaveLength(1)
  })

  it('takes at most 100 shipments per round, oldest deadline first', async () => {
    for (let i = 0; i < 105; i++) {
      await process()(registered(EXPECTED, { shipmentId: crypto.randomUUID() }))
    }

    await expect(scheduler().runOnce()).resolves.toEqual({ skipped: false, due: 100, opened: 100 })
    await expect(scheduler().runOnce()).resolves.toEqual({ skipped: false, due: 5, opened: 5 })
  })

  it('late data proving on time: the OPEN incident becomes RESOLVED, the row stays, no second event', async () => {
    await process()(registered(EXPECTED))
    await scheduler().runOnce()
    clock.set('2026-10-30T10:00:00Z')

    await expect(process()(delivered('2026-10-29T16:14:00Z'))).resolves.toMatchObject({ incident: 'resolved' })

    expect(await incidentRows(db.pool)).toMatchObject([
      { reason: 'NOT_DELIVERED_IN_TIME', status: 'RESOLVED', delivered_at: new Date('2026-10-29T16:14:00Z') },
    ])
    expect(await outboxRows(db.pool)).toHaveLength(1)
    expect((await getSla())?.incident?.status).toBe('RESOLVED')
  })

  it('a late delivery after NOT_DELIVERED_IN_TIME is stored on the incident: no second incident, no second event', async () => {
    await process()(registered(EXPECTED))
    await scheduler().runOnce()

    await expect(process()(delivered('2026-10-29T20:00:00Z'))).resolves.toMatchObject({ incident: 'updated' })

    expect(await incidentRows(db.pool)).toMatchObject([
      { reason: 'NOT_DELIVERED_IN_TIME', status: 'OPEN', delivered_at: new Date('2026-10-29T20:00:00Z') },
    ])
    expect(await outboxRows(db.pool)).toHaveLength(1)
  })

  it('a resolved incident is never reopened, by a later delivery or by the scheduler', async () => {
    await process()(registered(EXPECTED))
    await scheduler().runOnce()
    await process()(delivered('2026-10-29T16:14:00Z'))

    await process()(delivered('2026-10-29T20:00:00Z'))
    await scheduler().runOnce()

    expect(await incidentRows(db.pool)).toMatchObject([{ status: 'RESOLVED', delivered_at: new Date('2026-10-29T16:14:00Z') }])
    expect(await outboxRows(db.pool)).toHaveLength(1)
  })
})
