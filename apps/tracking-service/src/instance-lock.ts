import { StopSignal } from '@tt/messaging'
import pg from 'pg'

// Only one holder at a time (ADR-0017 R2): the running Tracking Service or a
// rebuild. A Postgres session advisory lock is held as long as the session that
// took it lives, and is released by Postgres when that session ends.

/** The one key of the lock, used by the service and by `pnpm tracking:rebuild`. */
export const INSTANCE_LOCK_KEY = 1_414_679_345 // "TRK1"

export const LOCK_HELD_MESSAGE = 'Tracking is already running or a rebuild is in progress'

/** Postgres answered, and another session holds the lock. */
export class InstanceLockHeldError extends Error {
  override name = 'InstanceLockHeldError'
  constructor() {
    super(LOCK_HELD_MESSAGE)
  }
}

/**
 * Opens a dedicated connection (never a pool client) and tries to take the lock
 * once, without waiting. Resolves with the connection that now holds the lock,
 * or null if another session holds it. Rejects if Postgres cannot be asked.
 * The connection has an 'error' listener, so losing it never ends the process.
 */
export async function tryInstanceLock(connectionString: string): Promise<pg.Client | null> {
  const client = new pg.Client({ connectionString, keepAlive: true, connectionTimeoutMillis: 5_000, query_timeout: 6_000 })
  client.on('error', () => {})
  try {
    await client.connect()
    const { rows } = await client.query<{ locked: boolean }>('SELECT pg_try_advisory_lock($1::bigint) AS locked', [
      INSTANCE_LOCK_KEY,
    ])
    if (rows[0]?.locked) return client
  } catch (err) {
    await client.end().catch(() => {})
    throw err
  }
  await client.end().catch(() => {})
  return null
}

export type InstanceLockLogger = {
  info(obj: object, msg?: string): void
  warn(obj: object, msg?: string): void
}

/** Backoff of the retries after the connection is lost; the defaults are those of ADR-0015 rule 2. */
export type InstanceLockTiming = { retryBaseMs: number; retryMaxMs: number }

export const DEFAULT_INSTANCE_LOCK_TIMING: InstanceLockTiming = { retryBaseMs: 1_000, retryMaxMs: 30_000 }

export type InstanceLock = {
  /** Resolves at once while the lock is held; after the connection was lost, once the lock is taken again. */
  whenHeld(): Promise<void>
  /** True while the lock is held. */
  readonly held: boolean
  /** Ends the connection, which releases the lock; stops retrying. Never rejects. */
  release(): Promise<void>
}

/**
 * Takes the lock for the service's whole life (ADR-0017 R2). Rejects with
 * InstanceLockHeldError if another session holds it, or with the connection
 * error if Postgres cannot be asked. Afterwards, if the connection is lost:
 * whenHeld() waits, the lock is taken again with a growing wait (logged as
 * warn), and whenHeld() resolves again once it is taken. If Postgres answers
 * but another session took the lock meanwhile, `onTakenByOther` is called once
 * and nothing is retried.
 */
export async function holdInstanceLock(options: {
  connectionString: string
  log: InstanceLockLogger
  onTakenByOther(err: InstanceLockHeldError): void
  timing?: Partial<InstanceLockTiming>
}): Promise<InstanceLock> {
  const { log } = options
  const timing = { ...DEFAULT_INSTANCE_LOCK_TIMING, ...options.timing }
  const signal = new StopSignal()
  let client: pg.Client | null = await tryInstanceLock(options.connectionString)
  if (!client) throw new InstanceLockHeldError()

  let held = true
  let regained: Promise<void> = Promise.resolve()
  let onRegained: () => void = () => {}

  function watch(watched: pg.Client) {
    let lastError: unknown
    watched.on('error', (err) => (lastError = err))
    watched.on('end', () => {
      if (signal.stopped || client !== watched) return
      client = null
      held = false
      regained = new Promise((resolve) => (onRegained = resolve))
      log.warn({ err: lastError, retryInMs: timing.retryBaseMs }, 'instance lock connection lost, consuming paused')
      void retake()
    })
  }

  /** Waits 1 s, 2 s, 4 s … (at most 30 s) before each attempt, as for a transient error (ADR-0015 rule 2). */
  async function retake(): Promise<void> {
    let failures = 0
    let retryInMs = timing.retryBaseMs
    while (await signal.sleep(retryInMs)) {
      let taken: pg.Client | null
      try {
        taken = await tryInstanceLock(options.connectionString)
      } catch (err) {
        failures += 1
        retryInMs = Math.min(timing.retryBaseMs * 2 ** failures, timing.retryMaxMs)
        log.warn({ err, failures, retryInMs }, 'taking the instance lock again failed, will retry')
        continue
      }
      if (signal.stopped) {
        await taken?.end().catch(() => {})
        return
      }
      if (!taken) {
        options.onTakenByOther(new InstanceLockHeldError())
        return
      }
      client = taken
      watch(taken)
      held = true
      log.info({ failures }, 'instance lock taken again, consuming resumed')
      onRegained()
      return
    }
  }

  watch(client)

  return {
    whenHeld: () => (held ? Promise.resolve() : regained),
    get held() {
      return held
    },
    async release() {
      signal.stop()
      held = false
      const open = client
      client = null
      await open?.end().catch(() => {})
    },
  }
}
