import type pg from 'pg'

type Queryable = Pick<pg.Pool | pg.PoolClient | pg.Client, 'query'>

// The rebuild marker (ADR-0017): a row in rebuild_state while a rebuild by event
// replay has not finished.

/** Sets the marker (one row at most); a marker left by an unfinished rebuild gets the new start time. */
export async function insertRebuildMarker(db: Queryable): Promise<void> {
  await db.query(
    `INSERT INTO rebuild_state (started_at) VALUES (now())
     ON CONFLICT (singleton) DO UPDATE SET started_at = EXCLUDED.started_at`,
  )
}

/** When the unfinished rebuild started, or null if there is no marker. */
export async function findRebuildMarker(db: Queryable): Promise<Date | null> {
  const { rows } = await db.query<{ started_at: Date }>('SELECT started_at FROM rebuild_state')
  return rows[0]?.started_at ?? null
}

/** Deletes the marker; true if there was one. */
export async function deleteRebuildMarker(db: Queryable): Promise<boolean> {
  const result = await db.query('DELETE FROM rebuild_state')
  return (result.rowCount ?? 0) > 0
}

/** SQL expression for the `rebuilding` flag, read in the same statement as the data. */
export const REBUILDING = 'EXISTS (SELECT 1 FROM rebuild_state)'
