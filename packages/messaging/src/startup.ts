import { jetstreamManager, type JetStreamManager } from '@nats-io/jetstream'
import type { NatsConnection } from '@nats-io/transport-node'
import { closeNats, connectNats, type NatsLogger } from './connection.js'
import { StopSignal } from './consume.js'

// Starting a service without NATS (ADR-0016 rule 4, ADR-0006 amendments 2026-12-04 and 2026-12-10).

/**
 * A startup check found something that waiting does not fix (a missing or
 * outdated setup, a lost database …): startNatsInBackground ends the startup
 * with it instead of retrying, and the service exits. Services extend it for
 * their own checks.
 */
export class StartupCheckFailedError extends Error {
  override name = 'StartupCheckFailedError'
}

/** Where a retried startup failure happened; only "connect" is known to be NATS. */
export type StartupStep = 'connect' | 'verify' | 'onReady'

export type NatsStartupTiming = {
  /** Pause between two attempts to connect and verify. */
  retryMs: number
  /** Each retry message ("waiting for NATS", "startup check failed, will retry") is logged at most this often. */
  waitingLogIntervalMs: number
}

export const DEFAULT_NATS_STARTUP_TIMING: NatsStartupTiming = {
  retryMs: 2_000,
  waitingLogIntervalMs: 30_000,
}

export type NatsStartupOptions = {
  url: string
  /** Client name shown by the server, e.g. "tracking-service". */
  name: string
  log: NatsLogger
  /**
   * Read-only checks after connecting (verifyStream, verifyConsumer, a
   * service's own checks). A StartupCheckFailedError (such as a NatsSetupError)
   * ends the startup; any other error is logged with the error itself and the
   * checks are tried again: the error's type and message tell its source.
   */
  verify(jsm: JetStreamManager): Promise<void>
  /**
   * Starts the service's NATS work (consumer, relay …), once, after the checks
   * passed. If it throws, it is called again after the next checks, so it must
   * not leave anything running when it throws.
   */
  onReady(nc: NatsConnection): Promise<void> | void
  timing?: Partial<NatsStartupTiming>
}

export type NatsStartup = {
  /** The connection once it is connected and verified and onReady has finished; before that undefined. */
  connection(): NatsConnection | undefined
  /**
   * Resolves with "ready" after onReady, or "stopped" after stopWaiting();
   * rejects with the StartupCheckFailedError of a failed check (a NatsSetupError
   * when the setup is missing or outdated).
   */
  readonly done: Promise<'ready' | 'stopped'>
  /**
   * Stops waiting for NATS. When it resolves, onReady is not called any more,
   * and if it was running it has finished. Never rejects.
   */
  stopWaiting(): Promise<void>
  /** Closes the connection, if there is one (closeNats). Never rejects. */
  close(): Promise<void>
}

/**
 * Connects to NATS in the background without a limit, verifies the setup and
 * then calls onReady, so the service can serve HTTP meanwhile:
 * - connecting fails (NATS unreachable, or JetStream does not answer yet): keep
 *   trying, and log "waiting for NATS" (step "connect");
 * - verify or onReady throws any other error: keep trying, and log "startup
 *   check failed, will retry" with the error and the step ("verify",
 *   "onReady"), since the source is not necessarily NATS;
 * - a check throws a StartupCheckFailedError (for example the stream or the
 *   consumer is missing or outdated): `done` rejects with it, and the service
 *   exits.
 * Each retry message is logged at most every `waitingLogIntervalMs`.
 * Once connected, the client itself reconnects without a limit and logs a lost
 * and a restored connection once each.
 */
export function startNatsInBackground(options: NatsStartupOptions): NatsStartup {
  const { log } = options
  const timing = { ...DEFAULT_NATS_STARTUP_TIMING, ...options.timing }
  const signal = new StopSignal()
  let nc: NatsConnection | undefined
  let ready: NatsConnection | undefined
  let starting: Promise<void> | undefined
  const lastLogged = new Map<string, number>()

  function logRetry(step: StartupStep, err: unknown) {
    const msg = step === 'connect' ? 'waiting for NATS' : 'startup check failed, will retry'
    const now = Date.now()
    const last = lastLogged.get(msg)
    if (last !== undefined && now - last < timing.waitingLogIntervalMs) return
    lastLogged.set(msg, now)
    log.info({ step, err }, msg)
  }

  async function connectAndVerify(): Promise<'ready' | 'stopped'> {
    while (!signal.stopped) {
      let step: StartupStep = 'connect'
      try {
        if (!nc) {
          const connected = await connectNats(options.url, {
            name: options.name,
            // Never give up reconnecting once connected.
            maxReconnectAttempts: -1,
            log,
          })
          // stopWaiting() came while connecting: nobody else will close it.
          if (signal.stopped) {
            await closeNats(connected)
            break
          }
          nc = connected
        }
        const jsm = await jetstreamManager(nc)
        step = 'verify'
        await options.verify(jsm)
        if (signal.stopped) break
        step = 'onReady'
        const openNc = nc
        starting = Promise.resolve(options.onReady(openNc))
        try {
          await starting
        } finally {
          starting = undefined
        }
        ready = openNc
        log.info({}, 'NATS connected and verified')
        return 'ready'
      } catch (err) {
        if (signal.stopped) break
        if (err instanceof StartupCheckFailedError) throw err
        logRetry(step, err)
        await signal.sleep(timing.retryMs)
      }
    }
    return 'stopped'
  }

  const done = connectAndVerify()
  // The service handles `done`; this only keeps an unobserved rejection from ending the process.
  done.catch(() => {})

  return {
    connection: () => ready,
    done,
    async stopWaiting() {
      signal.stop()
      // A connect or a check in progress is abandoned; onReady in progress is awaited.
      await starting?.catch(() => {})
    },
    async close() {
      if (nc) await closeNats(nc, { log })
    },
  }
}
