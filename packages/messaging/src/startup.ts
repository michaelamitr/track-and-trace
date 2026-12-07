import { jetstreamManager, type JetStreamManager } from '@nats-io/jetstream'
import type { NatsConnection } from '@nats-io/transport-node'
import { closeNats, connectNats, type NatsLogger } from './connection.js'
import { StopSignal } from './consume.js'
import { NatsSetupError } from './setup.js'

// Starting a service without NATS (ADR-0016 rule 4, ADR-0006 amendment 2026-12-04).

export type NatsStartupTiming = {
  /** Pause between two attempts to connect and verify. */
  retryMs: number
  /** "waiting for NATS" is logged at most this often. */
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
   * Read-only checks after connecting (verifyStream, verifyConsumer). A
   * NatsSetupError ends the startup; any other error means NATS is not usable
   * yet, and the checks are tried again.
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
   * rejects with the NatsSetupError when the setup is missing or outdated.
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
 * - NATS unreachable, or JetStream does not answer yet: keep trying, and log
 *   "waiting for NATS" at most every `waitingLogIntervalMs`;
 * - stream or consumer missing or outdated: `done` rejects with the
 *   NatsSetupError, and the service exits.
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
  let lastWaitingLog: number | undefined

  function logWaiting(err: unknown) {
    const now = Date.now()
    if (lastWaitingLog !== undefined && now - lastWaitingLog < timing.waitingLogIntervalMs) return
    lastWaitingLog = now
    log.info({ reason: err instanceof Error ? err.message : String(err) }, 'waiting for NATS')
  }

  async function connectAndVerify(): Promise<'ready' | 'stopped'> {
    while (!signal.stopped) {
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
        await options.verify(await jetstreamManager(nc))
        if (signal.stopped) break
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
        if (err instanceof NatsSetupError) throw err
        logWaiting(err)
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
