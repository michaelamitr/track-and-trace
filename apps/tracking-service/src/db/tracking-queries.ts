import type pg from 'pg'
import type {
  StoredConflict,
  StoredHistoryEntry,
  TrackingAnomalies,
  TrackingHistory,
  TrackingState,
} from '../domain/tracking-view.js'
import { REBUILDING } from './rebuild-state.js'

// The read side. Every query is ONE statement, so it sees one snapshot and never
// mixes rows from before and after a concurrent re-projection. It selects from
// shipment_tracking: no row means that the shipment is not known. The same
// statement reads whether a rebuild is in progress (ADR-0017 R6), so it always
// returns one row.

/** What a read found, and whether a rebuild was in progress in the same snapshot. */
export type Read<T> = { rebuilding: boolean; value: T | null }

const FROM_REBUILDING = `FROM (SELECT ${REBUILDING} AS rebuilding) r`

type Queryable = Pick<pg.Pool | pg.PoolClient, 'query'>

// Lists are read as JSON. Times are epoch milliseconds there: unlike a formatted
// time they do not depend on the time zone of the session.
type Json<T> = { [K in keyof T]: T[K] extends Date ? number : T[K] }

const HISTORY_ENTRY = `json_build_object(
  'eventId',    h.event_id,
  'eventType',  h.event_type,
  'status',     h.status,
  'occurredAt', extract(epoch FROM h.occurred_at) * 1000,
  'receivedAt', extract(epoch FROM h.received_at) * 1000,
  'facilityId', h.facility_id,
  'isAnomaly',  h.is_anomaly)`

const CONFLICT = `json_build_object(
  'eventId',         c.event_id,
  'streamSequence',  c.stream_sequence,
  'receivedAt',      extract(epoch FROM c.received_at) * 1000,
  'differingFields', c.differing_fields)`

function toHistoryEntry(entry: Json<StoredHistoryEntry>): StoredHistoryEntry {
  return { ...entry, occurredAt: new Date(entry.occurredAt), receivedAt: new Date(entry.receivedAt) }
}

function toConflict(conflict: Json<StoredConflict>): StoredConflict {
  return { ...conflict, receivedAt: new Date(conflict.receivedAt) }
}

export async function findTracking(db: Queryable, shipmentId: string): Promise<Read<TrackingState>> {
  const result = await db.query<{ rebuilding: boolean } & (TrackingState | { [K in keyof TrackingState]: null })>(
    `SELECT r.rebuilding,
            s.shipment_id     AS "shipmentId",
            s.tracking_number AS "trackingNumber",
            s.status,
            s.last_location   AS "lastLocation",
            s.last_event_at   AS "lastEventAt",
            s.delivered_at    AS "deliveredAt",
            s.updated_at      AS "updatedAt"
       ${FROM_REBUILDING}
       LEFT JOIN shipment_tracking s ON s.shipment_id = $1`,
    [shipmentId],
  )
  const { rebuilding, ...state } = result.rows[0]!
  return { rebuilding, value: state.shipmentId === null ? null : (state as TrackingState) }
}

export async function findHistory(db: Queryable, shipmentId: string): Promise<Read<TrackingHistory>> {
  const result = await db.query<{ rebuilding: boolean; shipment_id: string | null; events: Json<StoredHistoryEntry>[] }>(
    `SELECT r.rebuilding,
            s.shipment_id,
            (SELECT coalesce(json_agg(${HISTORY_ENTRY} ORDER BY h.position), '[]')
               FROM tracking_history h
              WHERE h.shipment_id = s.shipment_id) AS events
       ${FROM_REBUILDING}
       LEFT JOIN shipment_tracking s ON s.shipment_id = $1`,
    [shipmentId],
  )
  const row = result.rows[0]!
  return {
    rebuilding: row.rebuilding,
    value: row.shipment_id === null ? null : { shipmentId: row.shipment_id, events: row.events.map(toHistoryEntry) },
  }
}

export async function findAnomalies(db: Queryable, shipmentId: string): Promise<Read<TrackingAnomalies>> {
  const result = await db.query<{
    rebuilding: boolean
    shipment_id: string | null
    after_delivery: Json<StoredHistoryEntry>[]
    conflicts: Json<StoredConflict>[]
  }>(
    `SELECT r.rebuilding,
            s.shipment_id,
            (SELECT coalesce(json_agg(${HISTORY_ENTRY} ORDER BY h.position), '[]')
               FROM tracking_history h
              WHERE h.shipment_id = s.shipment_id AND h.is_anomaly) AS after_delivery,
            (SELECT coalesce(json_agg(${CONFLICT} ORDER BY c.stream_sequence), '[]')
               FROM tracking_conflicts c
              WHERE c.shipment_id = s.shipment_id) AS conflicts
       ${FROM_REBUILDING}
       LEFT JOIN shipment_tracking s ON s.shipment_id = $1`,
    [shipmentId],
  )
  const row = result.rows[0]!
  return {
    rebuilding: row.rebuilding,
    value:
      row.shipment_id === null
        ? null
        : {
            shipmentId: row.shipment_id,
            afterDelivery: row.after_delivery.map(toHistoryEntry),
            conflicts: row.conflicts.map(toConflict),
          },
  }
}

/** Whether a rebuild is in progress (GET /metrics). */
export async function findRebuilding(db: Queryable): Promise<boolean> {
  const result = await db.query<{ rebuilding: boolean }>(`SELECT ${REBUILDING} AS rebuilding`)
  return result.rows[0]!.rebuilding
}
