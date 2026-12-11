// Test fixtures only.
import { randomUUID } from 'node:crypto'
import type { LogisticsEvent, ShipmentRegisteredEvent } from '@tt/contracts'

export const SHIPMENT_ID = '0d40c8bb-e48f-4311-9223-1a54a7e197e4'
export const TRACKING_NUMBER = 'PF-4821093375'
export const RECIPIENT_ID = 'CUST-42'
export const DEADLINE = '2026-10-29T16:15:00.000Z'

type Overrides = { eventId?: string; shipmentId?: string; receivedAt?: string }

export function registered(
  overrides: Overrides & { recipientId?: string; trackingNumber?: string } = {},
): ShipmentRegisteredEvent {
  const shipmentId = overrides.shipmentId ?? SHIPMENT_ID
  const occurredAt = '2026-10-28T08:00:00Z'
  return {
    eventId: overrides.eventId ?? randomUUID(),
    eventType: 'shipment.registered',
    eventVersion: 1,
    shipmentId,
    occurredAt,
    receivedAt: overrides.receivedAt ?? occurredAt,
    correlationId: shipmentId,
    causationId: null,
    producer: 'shipment',
    data: {
      trackingNumber: overrides.trackingNumber ?? TRACKING_NUMBER,
      originFacilityId: 'DEPOT-PRAHA',
      destination: 'Brno',
      recipientId: overrides.recipientId ?? RECIPIENT_ID,
      expectedDeliveryAt: '2026-10-29T16:00:00Z',
    },
  }
}

export type DeliveredEvent = Extract<LogisticsEvent, { eventType: 'parcel.delivered' }>
export type BreachedEvent = Extract<LogisticsEvent, { eventType: 'sla.breached' }>

export function delivered(occurredAt = '2026-10-29T15:00:00Z', overrides: Overrides = {}): DeliveredEvent {
  const shipmentId = overrides.shipmentId ?? SHIPMENT_ID
  return {
    eventId: overrides.eventId ?? randomUUID(),
    eventType: 'parcel.delivered',
    eventVersion: 1,
    shipmentId,
    occurredAt,
    receivedAt: overrides.receivedAt ?? occurredAt,
    correlationId: shipmentId,
    causationId: null,
    producer: 'scan-ingestion',
    data: { facilityId: 'COURIER-BRNO-07', scannerId: 'HANDHELD-07' },
  }
}

export function breached(overrides: Overrides & { effectiveDeadline?: string } = {}): BreachedEvent {
  const shipmentId = overrides.shipmentId ?? SHIPMENT_ID
  const detectedAt = '2026-10-29T16:15:04.512Z'
  return {
    eventId: overrides.eventId ?? randomUUID(),
    eventType: 'sla.breached',
    eventVersion: 1,
    shipmentId,
    occurredAt: detectedAt,
    receivedAt: overrides.receivedAt ?? detectedAt,
    correlationId: shipmentId,
    causationId: null,
    producer: 'sla-monitoring',
    data: {
      incidentId: randomUUID(),
      expectedDeliveryAt: '2026-10-29T16:00:00.000Z',
      effectiveDeadline: overrides.effectiveDeadline ?? DEADLINE,
      reason: 'NOT_DELIVERED_IN_TIME',
      deliveredAt: null,
    },
  }
}
