import type { LogisticsEvent } from '@tt/contracts'
import { withTransaction } from '@tt/db'
import type pg from 'pg'
import type { Clock } from '../clock.js'
import { lockSlaState, storeDelivery, storeRegistration } from '../db/sla-state.js'
import { effectiveDeadlineOf, evaluateSla } from '../domain/sla.js'
import { applySlaDecision, type IncidentChange } from './apply-decision.js'

/** The events of the consumer "sla-monitoring". */
export type SlaEvent = Extract<LogisticsEvent, { eventType: 'shipment.registered' | 'parcel.delivered' }>

export function isSlaEvent(event: LogisticsEvent): event is SlaEvent {
  return event.eventType === 'shipment.registered' || event.eventType === 'parcel.delivered'
}

export type ProcessEventResult = {
  /** 'stored': the shipment's state changed; 'unchanged': a repeat, a copy or a later delivery. */
  result: 'stored' | 'unchanged'
  incident: IncidentChange
  incidentId: string | null
}

export type ProcessEvent = (event: SlaEvent) => Promise<ProcessEventResult>

/**
 * Processes one message in one transaction (ADR-0018); the promise resolves
 * only after the commit, so the caller can ack. Stores the registration (with
 * the deadline of the grace period now) or the earliest delivery, then
 * evaluates the shipment. A delivery's time is its occurredAt, never receivedAt.
 */
export function createProcessEvent(deps: { pool: pg.Pool; gracePeriodMs: number; clock: Clock }): ProcessEvent {
  return function processEvent(event) {
    return withTransaction(deps.pool, async (client) => {
      const stored =
        event.eventType === 'shipment.registered'
          ? await storeRegistration(
              client,
              event.shipmentId,
              new Date(event.data.expectedDeliveryAt),
              effectiveDeadlineOf(new Date(event.data.expectedDeliveryAt), deps.gracePeriodMs),
            )
          : await storeDelivery(client, event.shipmentId, new Date(event.occurredAt), event.eventId)

      const state = await lockSlaState(client, event.shipmentId)
      if (!state) throw new Error(`Shipment ${event.shipmentId} was stored but is not found`)
      // No deadline check here: a NOT_DELIVERED_IN_TIME incident comes only from the scheduler (S2).
      const applied = await applySlaDecision(client, state, evaluateSla(state.shipment, state.incident), deps.clock.now())
      return {
        result: stored ? 'stored' : 'unchanged',
        incident: applied.change,
        incidentId: applied.incident?.incidentId ?? null,
      }
    })
  }
}
