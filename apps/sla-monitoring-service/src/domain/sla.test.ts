import { describe, expect, it } from 'vitest'
import { SlaBreachedEventSchema } from '@tt/contracts'
import {
  effectiveDeadlineOf,
  evaluateSla,
  openIncident,
  slaStatus,
  type Incident,
  type ShipmentSla,
} from './sla.js'

const SHIPMENT_ID = '0d40c8bb-e48f-4311-9223-1a54a7e197e4'
const DELIVERY_ID = '4d36957b-6c2b-47e0-b784-13a9b00c0b67'
const at = (time: string) => new Date(`2026-10-29T${time}Z`)

const EXPECTED = at('16:00:00')
const DEADLINE = at('16:15:00')

function shipment(overrides: Partial<ShipmentSla> = {}): ShipmentSla {
  return {
    shipmentId: SHIPMENT_ID,
    expectedDeliveryAt: EXPECTED,
    effectiveDeadline: DEADLINE,
    deliveredAt: null,
    deliveredEventId: null,
    ...overrides,
  }
}

function deliveredAt(time: string): Partial<ShipmentSla> {
  return { deliveredAt: at(time), deliveredEventId: DELIVERY_ID }
}

function incident(overrides: Partial<Incident> = {}): Incident {
  return {
    incidentId: '7c9e6679-7425-40de-944b-e07fc1f90ae7',
    shipmentId: SHIPMENT_ID,
    reason: 'NOT_DELIVERED_IN_TIME',
    expectedDeliveryAt: EXPECTED,
    effectiveDeadline: DEADLINE,
    deliveredAt: null,
    detectedAt: at('16:15:10'),
    status: 'OPEN',
    resolvedAt: null,
    resolution: null,
    ...overrides,
  }
}

const NONE = { action: 'none' }

describe('evaluateSla', () => {
  describe('without an incident', () => {
    it('on time: delivered before the deadline → nothing (AC-09)', () => {
      expect(evaluateSla(shipment(deliveredAt('15:00:00')), null)).toEqual(NONE)
    })

    it('on time: delivered exactly at the effective deadline → nothing', () => {
      expect(evaluateSla(shipment(deliveredAt('16:15:00')), null)).toEqual(NONE)
    })

    it('within the grace period → nothing', () => {
      expect(evaluateSla(shipment(deliveredAt('16:10:00')), null)).toEqual(NONE)
    })

    it('late: delivered after the effective deadline → DELIVERED_LATE', () => {
      expect(evaluateSla(shipment(deliveredAt('16:15:01')), null)).toEqual({ action: 'open_incident', reason: 'DELIVERED_LATE' })
    })

    it('missing (scheduler): no delivery and the check is after the deadline → NOT_DELIVERED_IN_TIME', () => {
      expect(evaluateSla(shipment(), null, at('16:15:01'))).toEqual({ action: 'open_incident', reason: 'NOT_DELIVERED_IN_TIME' })
    })

    it('missing (scheduler): not before the deadline has passed', () => {
      expect(evaluateSla(shipment(), null, at('16:15:00'))).toEqual(NONE)
      expect(evaluateSla(shipment(), null, at('16:00:00'))).toEqual(NONE)
    })

    it('missing: a message never opens NOT_DELIVERED_IN_TIME, however late it is processed (S2)', () => {
      expect(evaluateSla(shipment(), null)).toEqual(NONE)
    })

    it('the scheduler never reports a delivered shipment as missing', () => {
      expect(evaluateSla(shipment(deliveredAt('15:00:00')), null, at('23:00:00'))).toEqual(NONE)
    })

    it('delivery before registration: waits, whatever the time (like AC-11)', () => {
      const unregistered = shipment({ expectedDeliveryAt: null, effectiveDeadline: null, ...deliveredAt('23:00:00') })
      expect(evaluateSla(unregistered, null)).toEqual(NONE)
      expect(evaluateSla(unregistered, null, at('23:59:00'))).toEqual(NONE)
    })

    it('delivery before registration: evaluated once the registration is stored', () => {
      expect(evaluateSla(shipment(deliveredAt('23:00:00')), null)).toEqual({ action: 'open_incident', reason: 'DELIVERED_LATE' })
    })
  })

  describe('with an incident', () => {
    it('late data proving on time: an OPEN NOT_DELIVERED_IN_TIME incident is resolved', () => {
      expect(evaluateSla(shipment(deliveredAt('16:14:00')), incident())).toEqual({
        action: 'update_incident',
        deliveredAt: at('16:14:00'),
        resolve: true,
      })
    })

    it('late delivery after NOT_DELIVERED_IN_TIME: stored on the incident, still OPEN, no second incident', () => {
      expect(evaluateSla(shipment(deliveredAt('18:00:00')), incident())).toEqual({
        action: 'update_incident',
        deliveredAt: at('18:00:00'),
        resolve: false,
      })
    })

    it('an earlier on-time delivery resolves a DELIVERED_LATE incident', () => {
      const late = incident({ reason: 'DELIVERED_LATE', deliveredAt: at('18:00:00') })
      expect(evaluateSla(shipment(deliveredAt('16:00:00')), late)).toEqual({
        action: 'update_incident',
        deliveredAt: at('16:00:00'),
        resolve: true,
      })
    })

    it('an earlier delivery that is still late only moves deliveredAt', () => {
      const late = incident({ reason: 'DELIVERED_LATE', deliveredAt: at('18:00:00') })
      expect(evaluateSla(shipment(deliveredAt('17:00:00')), late)).toEqual({
        action: 'update_incident',
        deliveredAt: at('17:00:00'),
        resolve: false,
      })
    })

    it('duplicates: the same delivery again changes nothing', () => {
      const late = incident({ reason: 'DELIVERED_LATE', deliveredAt: at('18:00:00') })
      expect(evaluateSla(shipment(deliveredAt('18:00:00')), late)).toEqual(NONE)
    })

    it('the scheduler never opens a second incident', () => {
      expect(evaluateSla(shipment(), incident(), at('23:00:00'))).toEqual(NONE)
    })

    it('no delivery known: nothing', () => {
      expect(evaluateSla(shipment(), incident())).toEqual(NONE)
    })

    it('a RESOLVED incident is never reopened', () => {
      const resolved = incident({
        deliveredAt: at('16:00:00'),
        status: 'RESOLVED',
        resolvedAt: at('16:20:00'),
        resolution: 'DELIVERED_ON_TIME_LATE_DATA',
      })
      expect(evaluateSla(shipment(deliveredAt('16:00:00')), resolved, at('23:00:00'))).toEqual(NONE)
      // An even earlier delivery is stored, the incident stays RESOLVED.
      expect(evaluateSla(shipment(deliveredAt('15:00:00')), resolved)).toEqual({
        action: 'update_incident',
        deliveredAt: at('15:00:00'),
        resolve: false,
      })
    })
  })
})

describe('slaStatus', () => {
  it.each([
    ['PENDING: registered, not delivered', shipment(), null, 'PENDING'],
    ['PENDING: delivered late, before the incident is written', shipment(deliveredAt('18:00:00')), null, 'PENDING'],
    ['MET: delivered on or before the deadline', shipment(deliveredAt('16:15:00')), null, 'MET'],
    ['BREACHED: incident OPEN', shipment(), incident(), 'BREACHED'],
    [
      'RESOLVED: incident RESOLVED',
      shipment(deliveredAt('16:00:00')),
      incident({ status: 'RESOLVED', resolvedAt: at('16:20:00'), resolution: 'DELIVERED_ON_TIME_LATE_DATA' }),
      'RESOLVED',
    ],
  ] as const)('%s', (_name, state, inc, status) => {
    expect(slaStatus(state, inc)).toBe(status)
  })
})

describe('openIncident', () => {
  const ids = { incidentId: '7c9e6679-7425-40de-944b-e07fc1f90ae7', eventId: 'e3b0c442-98fc-4c14-9afb-f4c8996fb924' }
  const detectedAt = new Date('2026-10-29T16:15:10.123Z')

  it('NOT_DELIVERED_IN_TIME: a valid sla.breached with deliveredAt and causationId null', () => {
    const { incident: opened, event } = openIncident(shipment(), 'NOT_DELIVERED_IN_TIME', ids, detectedAt)

    expect(opened).toEqual(incident({ detectedAt }))
    expect(SlaBreachedEventSchema.parse(event)).toEqual({
      eventId: ids.eventId,
      eventType: 'sla.breached',
      eventVersion: 1,
      shipmentId: SHIPMENT_ID,
      occurredAt: '2026-10-29T16:15:10.123Z',
      receivedAt: '2026-10-29T16:15:10.123Z',
      correlationId: SHIPMENT_ID,
      causationId: null,
      producer: 'sla-monitoring',
      data: {
        incidentId: ids.incidentId,
        expectedDeliveryAt: '2026-10-29T16:00:00.000Z',
        effectiveDeadline: '2026-10-29T16:15:00.000Z',
        reason: 'NOT_DELIVERED_IN_TIME',
        deliveredAt: null,
      },
    })
  })

  it('DELIVERED_LATE: deliveredAt and causationId = the delivery', () => {
    const { incident: opened, event } = openIncident(shipment(deliveredAt('18:00:00')), 'DELIVERED_LATE', ids, detectedAt)

    expect(opened.deliveredAt).toEqual(at('18:00:00'))
    expect(event.causationId).toBe(DELIVERY_ID)
    expect(event.data).toMatchObject({ reason: 'DELIVERED_LATE', deliveredAt: '2026-10-29T18:00:00.000Z' })
    expect(SlaBreachedEventSchema.safeParse(event).success).toBe(true)
  })

  it('refuses an unregistered shipment', () => {
    expect(() => openIncident(shipment({ expectedDeliveryAt: null, effectiveDeadline: null }), 'NOT_DELIVERED_IN_TIME', ids, detectedAt)).toThrow(
      /not registered/,
    )
  })
})

describe('effectiveDeadlineOf', () => {
  it('adds the grace period', () => {
    expect(effectiveDeadlineOf(EXPECTED, 15 * 60_000)).toEqual(DEADLINE)
    expect(effectiveDeadlineOf(EXPECTED, 0)).toEqual(EXPECTED)
  })
})
