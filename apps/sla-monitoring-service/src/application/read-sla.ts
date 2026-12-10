import { translateDatabaseError } from '@tt/db'
import type pg from 'pg'
import { countIncidents, findSlaState, type IncidentCounts, type SlaState } from '../db/sla-state.js'

/** The SLA of a registered shipment; null if it is unknown or not registered yet. */
export type GetSla = (shipmentId: string) => Promise<SlaState | null>

export type CountIncidents = () => Promise<IncidentCounts>

export function createGetSla(deps: { pool: pg.Pool }): GetSla {
  return async function getSla(shipmentId) {
    try {
      return await findSlaState(deps.pool, shipmentId)
    } catch (err) {
      throw translateDatabaseError(err)
    }
  }
}

export function createCountIncidents(deps: { pool: pg.Pool }): CountIncidents {
  return async function count() {
    try {
      return await countIncidents(deps.pool)
    } catch (err) {
      throw translateDatabaseError(err)
    }
  }
}
