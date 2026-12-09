import type pg from 'pg'

type Queryable = Pick<pg.Pool | pg.PoolClient | pg.Client, 'query'>

// The comparison of a rebuild (ADR-0017 R5). The snapshot stays in memory.

type Row = Record<string, unknown>

/** The read model without shipment_tracking.updated_at (processing time), in a deterministic order. */
export type ReadModelSnapshot = { shipments: Row[]; history: Row[]; conflicts: Row[] }

/** For information only: these may differ after a rebuild. */
export type Counts = { receivedMessages: number; quarantine: Record<string, number> }

/** Times as ISO strings, so equal instants compare equal; bigint stays text. */
function normalize(row: Row): Row {
  return Object.fromEntries(
    Object.entries(row).map(([key, value]) => [key, value instanceof Date ? value.toISOString() : value]),
  )
}

export async function readReadModel(db: Queryable): Promise<ReadModelSnapshot> {
  const shipments = await db.query(
    `SELECT shipment_id, tracking_number, status, last_location, last_event_at, delivered_at
       FROM shipment_tracking ORDER BY shipment_id`,
  )
  const history = await db.query(
    `SELECT shipment_id, position, event_id, event_type, status, occurred_at, received_at, facility_id, is_anomaly
       FROM tracking_history ORDER BY shipment_id, position`,
  )
  const conflicts = await db.query(
    `SELECT shipment_id, stream_sequence, event_id, received_at, differing_fields
       FROM tracking_conflicts ORDER BY shipment_id, stream_sequence`,
  )
  return {
    shipments: shipments.rows.map(normalize),
    history: history.rows.map(normalize),
    conflicts: conflicts.rows.map(normalize),
  }
}

export function isEmpty(snapshot: ReadModelSnapshot): boolean {
  return snapshot.shipments.length === 0 && snapshot.history.length === 0 && snapshot.conflicts.length === 0
}

export function describeSize(snapshot: ReadModelSnapshot): string {
  return `${snapshot.shipments.length} shipments, ${snapshot.history.length} history entries, ${snapshot.conflicts.length} conflicts`
}

export async function readCounts(db: Queryable): Promise<Counts> {
  const received = await db.query<{ count: string }>('SELECT count(*) FROM received_messages')
  const quarantine = await db.query<{ reason: string; count: string }>(
    'SELECT reason, count(*) FROM quarantined_events GROUP BY reason ORDER BY reason',
  )
  return {
    receivedMessages: Number(received.rows[0]!.count),
    quarantine: Object.fromEntries(quarantine.rows.map((row) => [row.reason, Number(row.count)])),
  }
}

const TABLES = [
  { name: 'shipment_tracking', rows: 'shipments', key: ['shipment_id'] },
  { name: 'tracking_history', rows: 'history', key: ['shipment_id', 'position'] },
  { name: 'tracking_conflicts', rows: 'conflicts', key: ['shipment_id', 'stream_sequence'] },
] as const

const show = (value: unknown) => JSON.stringify(value)

/** Every difference between the snapshot before and the read model after, as readable lines. */
export function compareReadModels(before: ReadModelSnapshot, after: ReadModelSnapshot): string[] {
  const differences: string[] = []
  for (const table of TABLES) {
    const keyOf = (row: Row) => table.key.map((column) => `${column}=${String(row[column])}`).join(', ')
    const afterByKey = new Map(after[table.rows].map((row) => [keyOf(row), row]))
    const beforeKeys = new Set<string>()
    for (const old of before[table.rows]) {
      const key = keyOf(old)
      beforeKeys.add(key)
      const now = afterByKey.get(key)
      if (!now) {
        differences.push(`${table.name} (${key}): missing after the rebuild`)
        continue
      }
      for (const column of Object.keys(old)) {
        if (show(old[column]) !== show(now[column])) {
          differences.push(`${table.name} (${key}): ${column} was ${show(old[column])}, is ${show(now[column])}`)
        }
      }
    }
    for (const now of after[table.rows]) {
      const key = keyOf(now)
      if (!beforeKeys.has(key)) differences.push(`${table.name} (${key}): new after the rebuild`)
    }
  }
  return differences
}

/** "INVALID 2, PROCESSING_FAILED 0" for the reasons of both counts. */
export function describeQuarantine(counts: Record<string, number>, reasons: readonly string[]): string {
  return reasons.map((reason) => `${reason} ${counts[reason] ?? 0}`).join(', ')
}
