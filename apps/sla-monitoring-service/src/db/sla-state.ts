import type pg from 'pg'
import type { BreachReason, Incident, IncidentStatus, Resolution, ShipmentSla } from '../domain/sla.js'

type Queryable = Pick<pg.Pool | pg.PoolClient, 'query'>

/**
 * Stores the registration (ADR-0018). A repeated registration (or another copy)
 * changes nothing: the first stored deadline stays. A row created by an earlier
 * delivery gets the registration. Returns true if something was stored.
 * Locks the row until the end of the transaction, also when nothing changes.
 */
export async function storeRegistration(
  db: Queryable,
  shipmentId: string,
  expectedDeliveryAt: Date,
  effectiveDeadline: Date,
): Promise<boolean> {
  const result = await db.query(
    `INSERT INTO sla_shipments (shipment_id, expected_delivery_at, effective_deadline)
     VALUES ($1, $2, $3)
     ON CONFLICT (shipment_id) DO UPDATE
        SET expected_delivery_at = EXCLUDED.expected_delivery_at,
            effective_deadline = EXCLUDED.effective_deadline
      WHERE sla_shipments.expected_delivery_at IS NULL`,
    [shipmentId, expectedDeliveryAt, effectiveDeadline],
  )
  return result.rowCount === 1
}

/**
 * Stores a delivery if it is the earliest known (R4): delivered_at and
 * delivered_event_id change together. A delivery before the registration is
 * stored too (like AC-11). Returns true if something was stored; locks the row.
 */
export async function storeDelivery(db: Queryable, shipmentId: string, deliveredAt: Date, eventId: string): Promise<boolean> {
  const result = await db.query(
    `INSERT INTO sla_shipments (shipment_id, delivered_at, delivered_event_id)
     VALUES ($1, $2, $3)
     ON CONFLICT (shipment_id) DO UPDATE
        SET delivered_at = EXCLUDED.delivered_at,
            delivered_event_id = EXCLUDED.delivered_event_id
      WHERE sla_shipments.delivered_at IS NULL OR EXCLUDED.delivered_at < sla_shipments.delivered_at`,
    [shipmentId, deliveredAt, eventId],
  )
  return result.rowCount === 1
}

export type SlaState = { shipment: ShipmentSla; incident: Incident | null }

type StateRow = {
  shipment_id: string
  expected_delivery_at: Date | null
  effective_deadline: Date | null
  delivered_at: Date | null
  delivered_event_id: string | null
  incident_id: string | null
  reason: BreachReason | null
  incident_expected_delivery_at: Date | null
  incident_effective_deadline: Date | null
  incident_delivered_at: Date | null
  detected_at: Date | null
  status: IncidentStatus | null
  resolved_at: Date | null
  resolution: Resolution | null
}

export const STATE_COLUMNS = `
  s.shipment_id, s.expected_delivery_at, s.effective_deadline, s.delivered_at, s.delivered_event_id,
  i.incident_id, i.reason, i.expected_delivery_at AS incident_expected_delivery_at,
  i.effective_deadline AS incident_effective_deadline, i.delivered_at AS incident_delivered_at,
  i.detected_at, i.status, i.resolved_at, i.resolution`

export function toSlaState(row: StateRow): SlaState {
  return {
    shipment: {
      shipmentId: row.shipment_id,
      expectedDeliveryAt: row.expected_delivery_at,
      effectiveDeadline: row.effective_deadline,
      deliveredAt: row.delivered_at,
      deliveredEventId: row.delivered_event_id,
    },
    incident:
      row.incident_id === null
        ? null
        : {
            incidentId: row.incident_id,
            shipmentId: row.shipment_id,
            reason: row.reason!,
            expectedDeliveryAt: row.incident_expected_delivery_at!,
            effectiveDeadline: row.incident_effective_deadline!,
            deliveredAt: row.incident_delivered_at,
            detectedAt: row.detected_at!,
            status: row.status!,
            resolvedAt: row.resolved_at,
            resolution: row.resolution,
          },
  }
}

/**
 * The shipment and its incident, with the shipment row locked until the end of
 * the transaction: every writer of a shipment (the consumer, the scheduler, a
 * second instance) locks this row first, so they never decide on the same
 * shipment at the same time. null if the shipment has no row.
 *
 * Two statements: the lock first, then the read. Under READ COMMITTED a
 * statement that waited for a row lock still sees the other tables as of its
 * start, so a join in the locking statement could miss an incident committed by
 * the writer it waited for. The second statement sees it.
 */
export async function lockSlaState(client: pg.PoolClient, shipmentId: string): Promise<SlaState | null> {
  const locked = await client.query('SELECT 1 FROM sla_shipments WHERE shipment_id = $1 FOR UPDATE', [shipmentId])
  if (locked.rowCount === 0) return null
  const { rows } = await client.query<StateRow>(
    `SELECT ${STATE_COLUMNS}
       FROM sla_shipments s
       LEFT JOIN sla_incidents i ON i.shipment_id = s.shipment_id
      WHERE s.shipment_id = $1`,
    [shipmentId],
  )
  return rows[0] ? toSlaState(rows[0]) : null
}

/** Inserts the incident unless the shipment has one (UNIQUE shipment_id). Returns true if inserted. */
export async function insertIncidentIfNew(db: Queryable, incident: Incident): Promise<boolean> {
  const result = await db.query(
    `INSERT INTO sla_incidents
       (incident_id, shipment_id, reason, expected_delivery_at, effective_deadline, delivered_at, detected_at, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'OPEN')
     ON CONFLICT (shipment_id) DO NOTHING`,
    [
      incident.incidentId,
      incident.shipmentId,
      incident.reason,
      incident.expectedDeliveryAt,
      incident.effectiveDeadline,
      incident.deliveredAt,
      incident.detectedAt,
    ],
  )
  return result.rowCount === 1
}

/** Stores the delivery on the incident and, with `resolved`, resolves an OPEN incident. Never deletes it. */
export async function updateIncidentDelivery(
  db: Queryable,
  shipmentId: string,
  deliveredAt: Date,
  resolved: { at: Date; resolution: Resolution } | null,
): Promise<void> {
  if (!resolved) {
    await db.query('UPDATE sla_incidents SET delivered_at = $2 WHERE shipment_id = $1', [shipmentId, deliveredAt])
    return
  }
  await db.query(
    `UPDATE sla_incidents
        SET delivered_at = $2, status = 'RESOLVED', resolved_at = $3, resolution = $4
      WHERE shipment_id = $1 AND status = 'OPEN'`,
    [shipmentId, deliveredAt, resolved.at, resolved.resolution],
  )
}

/**
 * Registered shipments past their deadline at `now`, without a delivery and
 * without an incident, oldest deadline first (the scheduler's candidates).
 */
export async function findDueShipments(db: Queryable, now: Date, limit: number): Promise<string[]> {
  const { rows } = await db.query<{ shipment_id: string }>(
    `SELECT s.shipment_id
       FROM sla_shipments s
      WHERE s.effective_deadline < $1
        AND s.delivered_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM sla_incidents i WHERE i.shipment_id = s.shipment_id)
      ORDER BY s.effective_deadline, s.shipment_id
      LIMIT $2`,
    [now, limit],
  )
  return rows.map((row) => row.shipment_id)
}

/** The SLA of a registered shipment in ONE statement; null if unknown or not registered yet. */
export async function findSlaState(db: Queryable, shipmentId: string): Promise<SlaState | null> {
  const { rows } = await db.query<StateRow>(
    `SELECT ${STATE_COLUMNS}
       FROM sla_shipments s
       LEFT JOIN sla_incidents i ON i.shipment_id = s.shipment_id
      WHERE s.shipment_id = $1 AND s.effective_deadline IS NOT NULL`,
    [shipmentId],
  )
  return rows[0] ? toSlaState(rows[0]) : null
}

export type IncidentCounts = { open: number; resolved: number }

/** Incidents by status in one statement (GET /metrics). */
export async function countIncidents(db: Queryable): Promise<IncidentCounts> {
  const { rows } = await db.query<{ open: number; resolved: number }>(
    `SELECT count(*) FILTER (WHERE status = 'OPEN')::int     AS open,
            count(*) FILTER (WHERE status = 'RESOLVED')::int AS resolved
       FROM sla_incidents`,
  )
  return { open: rows[0]!.open, resolved: rows[0]!.resolved }
}
