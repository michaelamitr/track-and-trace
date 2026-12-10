import { randomUUID } from 'node:crypto'
import { insertOutboxEvent } from '@tt/outbox'
import type pg from 'pg'
import { insertIncidentIfNew, updateIncidentDelivery, type SlaState } from '../db/sla-state.js'
import { openIncident, type Incident, type SlaDecision } from '../domain/sla.js'

export type IncidentChange = 'opened' | 'updated' | 'resolved' | null

export type Applied = { change: IncidentChange; incident: Incident | null }

/**
 * Writes what evaluateSla decided, in the caller's transaction, which holds the
 * shipment's row lock (lockSlaState). A new incident and its sla.breached outbox
 * row are written together; if the shipment has an incident already (UNIQUE
 * shipment_id), neither is written. Resolving publishes nothing (S3).
 */
export async function applySlaDecision(
  client: pg.PoolClient,
  state: SlaState,
  decision: SlaDecision,
  now: Date,
  newId: () => string = randomUUID,
): Promise<Applied> {
  switch (decision.action) {
    case 'none':
      return { change: null, incident: state.incident }
    case 'open_incident': {
      const { incident, event } = openIncident(
        state.shipment,
        decision.reason,
        { incidentId: newId(), eventId: newId() },
        now,
      )
      if (!(await insertIncidentIfNew(client, incident))) return { change: null, incident: state.incident }
      await insertOutboxEvent(client, event)
      return { change: 'opened', incident }
    }
    case 'update_incident': {
      const resolved = decision.resolve ? { at: now, resolution: 'DELIVERED_ON_TIME_LATE_DATA' as const } : null
      await updateIncidentDelivery(client, state.shipment.shipmentId, decision.deliveredAt, resolved)
      return { change: decision.resolve ? 'resolved' : 'updated', incident: state.incident }
    }
  }
}
