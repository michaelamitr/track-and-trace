import type { JetStreamManager } from '@nats-io/jetstream'
import { LOGISTICS_STREAM, resetConsumer } from '@tt/messaging'
import pg from 'pg'
import { findRebuildMarker, insertRebuildMarker } from '../db/rebuild-state.js'
import { QUARANTINE_REASONS } from '../http/schemas.js'
import { tryInstanceLock } from '../instance-lock.js'
import { TRACKING_COMPOSE_SERVICE, type ComposeControl } from './compose.js'
import {
  compareReadModels,
  describeQuarantine,
  describeSize,
  isEmpty,
  readCounts,
  readReadModel,
  type Counts,
  type ReadModelSnapshot,
} from './snapshot.js'

// `pnpm tracking:rebuild` (ADR-0017): rebuilds Tracking's database by replaying
// the stream through the normal "tracking" consumer.

export const EXIT = { done: 0, failed: 1, lockHeld: 2 } as const

export type RebuildTiming = {
  /** How often the marker is checked while Tracking replays. */
  pollMs: number
  /** Progress is printed at most this often. */
  progressMs: number
}

export const DEFAULT_REBUILD_TIMING: RebuildTiming = { pollMs: 500, progressMs: 2_000 }

export type RebuildOptions = {
  /** tracking_owner (TRACKING_MIGRATIONS_DATABASE_URL): may empty the tables. */
  databaseUrl: string
  jsm: JetStreamManager
  /** Compose mode (true): stops and starts tracking-service. Dev mode (false, --no-compose): never calls compose. */
  useCompose: boolean
  compose: ComposeControl
  /** How long to wait for the replay (--timeout). */
  timeoutMs: number
  print(line: string): void
  timing?: Partial<RebuildTiming>
  /** Test seam: runs after step 5 (consumer reset) and before step 6 (tables emptied). */
  afterConsumerReset?: () => Promise<void>
}

/** The tables emptied in step 6: everything derived from the stream, and the quarantine (R3). Never pgmigrations. */
export const REBUILT_TABLES = [
  'received_messages',
  'shipment_tracking',
  'tracking_history',
  'tracking_conflicts',
  'quarantined_events',
] as const

const STOP_HINT = [
  '  Compose mode: docker compose stop tracking-service, then run pnpm tracking:rebuild again.',
  '  Dev mode: stop pnpm dev:tracking (Ctrl+C), then run pnpm tracking:rebuild --no-compose.',
]

const RERUN_HINT = 'Running pnpm tracking:rebuild again is safe.'

class StepFailed extends Error {}

/** Runs the steps of ADR-0017 R4 in order and resolves to the exit code; never rejects. */
export async function runRebuild(options: RebuildOptions): Promise<number> {
  const { print } = options
  const compose = options.useCompose ? options.compose : null
  const timing = { ...DEFAULT_REBUILD_TIMING, ...options.timing }
  const db = new pg.Client({ connectionString: options.databaseUrl })
  db.on('error', () => {})
  let lock: pg.Client | null = null
  let started = false

  async function releaseLock() {
    const held = lock
    lock = null
    await held?.end().catch(() => {})
  }

  try {
    // 1. Stop Tracking.
    if (compose) {
      print(`1. Stopping ${TRACKING_COMPOSE_SERVICE} (docker compose stop).`)
      await compose.stop(TRACKING_COMPOSE_SERVICE)
    } else {
      print('1. Dev mode (--no-compose): Tracking must already be stopped.')
    }

    // 2. Take the lock, without waiting.
    lock = await tryInstanceLock(options.databaseUrl)
    if (!lock) {
      print('Tracking is still running, or another rebuild is in progress: the instance lock is held.')
      for (const line of STOP_HINT) print(line)
      return EXIT.lockHeld
    }
    print('2. Instance lock taken: Tracking cannot start until the reset is done.')
    await db.connect()

    // 3. The marker of an unfinished rebuild.
    const unfinished = await findRebuildMarker(db)
    if (unfinished) {
      print(
        `3. A previous rebuild (started ${unfinished.toISOString()}) did not finish: ` +
          'the read model may be incomplete, so no snapshot is taken.',
      )
    } else {
      print('3. No unfinished rebuild.')
    }

    // 4. Snapshot.
    const countsBefore = await readCounts(db)
    let snapshot: ReadModelSnapshot | null = null
    if (!unfinished) {
      const read = await readReadModel(db)
      if (isEmpty(read)) {
        print('4. The read model is empty (for example a lost database): nothing to compare afterwards.')
      } else {
        snapshot = read
        print(`4. Snapshot taken: ${describeSize(read)}.`)
      }
    } else {
      print('4. Snapshot skipped.')
    }

    // 5. Read the stream from the start again (R1).
    const consumer = await resetConsumer(options.jsm, 'tracking')
    print(`5. Consumer "tracking" deleted and created again: ${consumer.num_pending} messages to replay.`)
    await options.afterConsumerReset?.()

    // 6. Empty the tables and set the marker, in one transaction.
    const deleted = await resetTables(db)
    print(`6. Tables emptied (${REBUILT_TABLES.join(', ')}); rebuild marker set.`)
    print(`   Quarantine rows deleted: ${describeQuarantine(deleted, QUARANTINE_REASONS)}.`)

    // 7. Let Tracking run again.
    await releaseLock()
    if (compose) {
      print(`7. Lock released. Starting ${TRACKING_COMPOSE_SERVICE} (docker compose start).`)
      await compose.start(TRACKING_COMPOSE_SERVICE)
    } else {
      print('7. Lock released. Start Tracking now (pnpm dev:tracking)')
    }
    started = true

    // 8. Wait until Tracking has caught up with the stream.
    const finished = await waitForReplay(db, options, timing)
    if (!finished) return EXIT.failed

    // 9. Compare.
    return await summarize(db, snapshot, countsBefore, print)
  } catch (err) {
    print(`Rebuild failed: ${err instanceof Error ? err.message : String(err)}`)
    if (compose && !started) {
      print(`${TRACKING_COMPOSE_SERVICE} stays stopped. ${RERUN_HINT}`)
    } else {
      print(RERUN_HINT)
    }
    return EXIT.failed
  } finally {
    await releaseLock()
    await db.end().catch(() => {})
  }
}

/** Step 6: one transaction. Returns the quarantine rows deleted, per reason. */
async function resetTables(db: pg.Client): Promise<Record<string, number>> {
  await db.query('BEGIN')
  try {
    const { rows } = await db.query<{ reason: string; count: string }>(
      'SELECT reason, count(*) FROM quarantined_events GROUP BY reason',
    )
    await db.query(`TRUNCATE ${REBUILT_TABLES.join(', ')}`)
    await insertRebuildMarker(db)
    await db.query('COMMIT')
    return Object.fromEntries(rows.map((row) => [row.reason, Number(row.count)]))
  } catch (err) {
    await db.query('ROLLBACK').catch(() => {})
    throw err
  }
}

/** Step 8: true once the marker is gone, false after the timeout. */
async function waitForReplay(db: pg.Client, options: RebuildOptions, timing: RebuildTiming): Promise<boolean> {
  const { print } = options
  const seconds = Math.round(options.timeoutMs / 1000)
  print(`8. Waiting for Tracking to replay the stream (at most ${seconds} s).`)
  const start = Date.now()
  let lastProgress = start
  for (;;) {
    if (!(await findRebuildMarker(db))) {
      print(`   Replay finished after ${((Date.now() - start) / 1000).toFixed(1)} s.`)
      return true
    }
    const now = Date.now()
    if (now - start >= options.timeoutMs) {
      print(`Tracking did not finish the replay within ${seconds} s.`)
      print('  Check the Tracking logs (docker compose logs tracking-service, or the pnpm dev:tracking terminal)')
      print('  and GET /metrics: "rebuilding" and consumer.pending show whether the replay is still running.')
      print('  If it is, it finishes on its own; the comparison is not possible any more (the snapshot was in memory).')
      return false
    }
    if (now - lastProgress >= timing.progressMs) {
      lastProgress = now
      print(`   ${await describeBacklog(options.jsm)}`)
    }
    await new Promise((resolve) => setTimeout(resolve, timing.pollMs))
  }
}

async function describeBacklog(jsm: JetStreamManager): Promise<string> {
  try {
    const info = await jsm.consumers.info(LOGISTICS_STREAM.name, 'tracking')
    return `Replaying: ${info.num_pending} messages pending, ${info.num_ack_pending} in progress.`
  } catch (err) {
    return `Replaying: pending unknown (NATS: ${err instanceof Error ? err.message : String(err)}).`
  }
}

/** Step 9. */
async function summarize(
  db: pg.Client,
  snapshot: ReadModelSnapshot | null,
  countsBefore: Counts,
  print: (line: string) => void,
): Promise<number> {
  const after = await readReadModel(db)
  const countsAfter = await readCounts(db)
  print('9. Summary')
  print(`   received_messages: ${countsBefore.receivedMessages} → ${countsAfter.receivedMessages}`)
  const reasons = QUARANTINE_REASONS
  print(
    `   quarantine: ${describeQuarantine(countsBefore.quarantine, reasons)} → ${describeQuarantine(countsAfter.quarantine, reasons)}`,
  )
  print('   (for information only; they may differ, for example after a code fix)')

  if (!snapshot) {
    print(`   Nothing to compare. Rebuilt read model: ${describeSize(after)}.`)
    return EXIT.done
  }
  const differences = compareReadModels(snapshot, after)
  if (differences.length === 0) {
    print(`   identical: ${describeSize(after)}`)
    return EXIT.done
  }
  print(`   The read model differs from the snapshot (${differences.length} differences):`)
  for (const difference of differences.slice(0, 10)) print(`   - ${difference}`)
  if (differences.length > 10) print(`   … and ${differences.length - 10} more`)
  return EXIT.failed
}
