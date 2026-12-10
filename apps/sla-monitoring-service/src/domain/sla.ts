import type { SlaBreachedEvent } from '@tt/contracts'

// The SLA rules of ADR-0018, as pure functions: no database, no clock, no NATS.

export const BREACH_REASONS = ['NOT_DELIVERED_IN_TIME', 'DELIVERED_LATE'] as const
export type BreachReason = (typeof BREACH_REASONS)[number]

export const INCIDENT_STATUSES = ['OPEN', 'RESOLVED'] as const
export type IncidentStatus = (typeof INCIDENT_STATUSES)[number]

/** Why an incident was resolved; the only one so far. */
export const RESOLUTIONS = ['DELIVERED_ON_TIME_LATE_DATA'] as const
export type Resolution = (typeof RESOLUTIONS)[number]

export const SLA_STATUSES = ['PENDING', 'MET', 'BREACHED', 'RESOLVED'] as const
export type SlaStatus = (typeof SLA_STATUSES)[number]

/** What SLA Monitoring knows about a shipment (one row of sla_shipments). */
export type ShipmentSla = {
  shipmentId: string
  /** null until shipment.registered is processed. */
  expectedDeliveryAt: Date | null
  /** expectedDeliveryAt + the grace period at registration; null until registered. */
  effectiveDeadline: Date | null
  /** The earliest occurredAt of a parcel.delivered; null while no delivery is known. */
  deliveredAt: Date | null
  /** The eventId of that delivery. */
  deliveredEventId: string | null
}

export type Incident = {
  incidentId: string
  shipmentId: string
  reason: BreachReason
  expectedDeliveryAt: Date
  effectiveDeadline: Date
  deliveredAt: Date | null
  detectedAt: Date
  status: IncidentStatus
  resolvedAt: Date | null
  resolution: Resolution | null
}

export type SlaDecision =
  | { action: 'none' }
  /** Create the incident and its sla.breached in one transaction. */
  | { action: 'open_incident'; reason: BreachReason }
  /** Store the delivery on the incident and, if `resolve`, resolve it. Never an event. */
  | { action: 'update_incident'; deliveredAt: Date; resolve: boolean }

const NONE: SlaDecision = { action: 'none' }

/**
 * Evaluates a shipment after every change (ADR-0018):
 * - not registered: nothing; a known delivery waits for the registration (like AC-11);
 * - no incident, delivered after the effective deadline: DELIVERED_LATE;
 * - no incident, delivered on or before it: nothing (AC-09);
 * - no incident, no delivery, and `deadlineCheckAt` is after the deadline:
 *   NOT_DELIVERED_IN_TIME. Only the scheduler passes `deadlineCheckAt`, and only
 *   while the consumer has caught up (S2), so processing a message never
 *   creates this incident;
 * - an incident and a known delivery: the delivery is stored on the incident; an
 *   OPEN incident whose delivery turns out to be on time is resolved
 *   (late data). Never a second incident, and a RESOLVED incident is never
 *   reopened: deliveredAt only moves earlier.
 */
export function evaluateSla(shipment: ShipmentSla, incident: Incident | null, deadlineCheckAt?: Date): SlaDecision {
  const deadline = shipment.effectiveDeadline
  if (deadline === null) return NONE
  const delivered = shipment.deliveredAt

  if (incident) {
    if (delivered === null) return NONE
    const resolve = incident.status === 'OPEN' && delivered.getTime() <= deadline.getTime()
    const changed = incident.deliveredAt?.getTime() !== delivered.getTime()
    return resolve || changed ? { action: 'update_incident', deliveredAt: delivered, resolve } : NONE
  }

  if (delivered !== null) {
    return delivered.getTime() > deadline.getTime() ? { action: 'open_incident', reason: 'DELIVERED_LATE' } : NONE
  }
  if (deadlineCheckAt && deadline.getTime() < deadlineCheckAt.getTime()) {
    return { action: 'open_incident', reason: 'NOT_DELIVERED_IN_TIME' }
  }
  return NONE
}

/**
 * The status shown by GET /sla/:shipmentId. PENDING may already be past the
 * deadline: the incident is created by the next scheduler round.
 */
export function slaStatus(shipment: ShipmentSla, incident: Incident | null): SlaStatus {
  if (incident) return incident.status === 'OPEN' ? 'BREACHED' : 'RESOLVED'
  const { deliveredAt, effectiveDeadline } = shipment
  if (deliveredAt && effectiveDeadline && deliveredAt.getTime() <= effectiveDeadline.getTime()) return 'MET'
  return 'PENDING'
}

/**
 * A new OPEN incident of a registered shipment and its sla.breached event.
 * occurredAt and receivedAt are the detection time (the producer detects it
 * itself, like Shipment's registration). causationId: the delivery for
 * DELIVERED_LATE; null for NOT_DELIVERED_IN_TIME, whose cause is time, not an event.
 */
export function openIncident(
  shipment: ShipmentSla,
  reason: BreachReason,
  ids: { incidentId: string; eventId: string },
  detectedAt: Date,
): { incident: Incident; event: SlaBreachedEvent } {
  const { expectedDeliveryAt, effectiveDeadline } = shipment
  if (!expectedDeliveryAt || !effectiveDeadline) {
    throw new Error(`Shipment ${shipment.shipmentId} is not registered: no incident can be opened`)
  }
  const deliveredAt = reason === 'DELIVERED_LATE' ? shipment.deliveredAt : null
  if (reason === 'DELIVERED_LATE' && !deliveredAt) {
    throw new Error(`Shipment ${shipment.shipmentId} has no delivery: it cannot be delivered late`)
  }
  const incident: Incident = {
    incidentId: ids.incidentId,
    shipmentId: shipment.shipmentId,
    reason,
    expectedDeliveryAt,
    effectiveDeadline,
    deliveredAt,
    detectedAt,
    status: 'OPEN',
    resolvedAt: null,
    resolution: null,
  }
  const at = detectedAt.toISOString()
  const event: SlaBreachedEvent = {
    eventId: ids.eventId,
    eventType: 'sla.breached',
    eventVersion: 1,
    shipmentId: shipment.shipmentId,
    occurredAt: at,
    receivedAt: at,
    correlationId: shipment.shipmentId,
    causationId: reason === 'DELIVERED_LATE' ? shipment.deliveredEventId : null,
    producer: 'sla-monitoring',
    data: {
      incidentId: ids.incidentId,
      expectedDeliveryAt: expectedDeliveryAt.toISOString(),
      effectiveDeadline: effectiveDeadline.toISOString(),
      reason,
      deliveredAt: deliveredAt?.toISOString() ?? null,
    },
  }
  return { incident, event }
}

/** The deadline stored at registration: later changes of the grace period do not change it. */
export function effectiveDeadlineOf(expectedDeliveryAt: Date, gracePeriodMs: number): Date {
  return new Date(expectedDeliveryAt.getTime() + gracePeriodMs)
}
