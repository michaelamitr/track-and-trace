import type { JetStreamManager } from '@nats-io/jetstream'
import { translateDatabaseError } from '@tt/db'
import { LOGISTICS_STREAM, StartupCheckFailedError } from '@tt/messaging'
import type pg from 'pg'
import { REBUILDING } from './db/rebuild-state.js'

/**
 * Tracking's database is empty although the consumer "tracking" has already
 * acked deliveries (ADR-0017 R8). A StartupCheckFailedError, so
 * startNatsInBackground ends the startup with it, like a missing or outdated
 * setup: waiting does not help, a rebuild must run.
 */
export class LostDatabaseError extends StartupCheckFailedError {
  override name = 'LostDatabaseError'
}

/**
 * Startup check (ADR-0017 R8), after the stream and the consumer are verified
 * and before the consumer starts. Every acked message is recorded first (in
 * received_messages, or in quarantined_events), so an empty database with a
 * consumer that has acked a delivery means that the database was lost.
 *
 * Skipped while the rebuild marker exists. Uses ack_floor.consumer_seq (the
 * consumer's deliveries), never stream sequences: messages outside the
 * consumer's filter must not count.
 *
 * An unreachable database is thrown as DatabaseUnavailableError; the startup
 * retries the checks and logs that error, not "waiting for NATS".
 */
export async function verifyDatabaseNotLost(deps: { pool: pg.Pool; jsm: JetStreamManager }): Promise<void> {
  let state: { rebuilding: boolean; has_rows: boolean }
  try {
    const { rows } = await deps.pool.query<{ rebuilding: boolean; has_rows: boolean }>(
      `SELECT ${REBUILDING} AS rebuilding,
              EXISTS (SELECT 1 FROM received_messages) OR EXISTS (SELECT 1 FROM quarantined_events) AS has_rows`,
    )
    state = rows[0]!
  } catch (err) {
    throw translateDatabaseError(err)
  }
  const { rebuilding, has_rows: hasRows } = state
  if (rebuilding || hasRows) return

  const info = await deps.jsm.consumers.info(LOGISTICS_STREAM.name, 'tracking')
  const acked = info.ack_floor.consumer_seq
  if (acked === 0) return
  const deliveries = acked === 1 ? '1 delivery' : `${acked} deliveries`
  throw new LostDatabaseError(
    `Tracking's database is empty, but consumer tracking has already acked ${deliveries}: ` +
      `Tracking's data was lost. Run pnpm tracking:rebuild, see RUNBOOK.md, Restoring or losing Tracking's database.`,
  )
}
