// Test fixtures only.
import { randomUUID } from 'node:crypto'
import type { LogisticsEvent, ShipmentRegisteredEvent } from '@tt/contracts'

export const SHIPMENT_ID = '0d40c8bb-e48f-4311-9223-1a54a7e197e4'

type Overrides = { eventId?: string; shipmentId?: string; receivedAt?: string }

/** shipment.registered; occurredAt does not matter to SLA, expectedDeliveryAt does. */
export function registered(expectedDeliveryAt: string, overrides: Overrides = {}): ShipmentRegisteredEvent {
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
      trackingNumber: 'PF-4821093375',
      originFacilityId: 'DEPOT-PRAHA',
      destination: 'Brno',
      recipientId: 'CUST-42',
      expectedDeliveryAt,
    },
  }
}

export type DeliveredEvent = Extract<LogisticsEvent, { eventType: 'parcel.delivered' }>

/** A scan event, parcel.delivered by default. */
export function parcel(
  eventType: Extract<LogisticsEvent, { producer: 'scan-ingestion' }>['eventType'],
  occurredAt: string,
  overrides: Overrides = {},
): DeliveredEvent {
  const shipmentId = overrides.shipmentId ?? SHIPMENT_ID
  return {
    eventId: overrides.eventId ?? randomUUID(),
    eventType: eventType as 'parcel.delivered',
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

export function delivered(occurredAt: string, overrides: Overrides = {}): DeliveredEvent {
  return parcel('parcel.delivered', occurredAt, overrides)
}
