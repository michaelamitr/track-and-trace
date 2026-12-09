import { runShutdown, type ShutdownLogger } from '@tt/lifecycle'

export type ShutdownDeps = {
  /** The background NATS startup: stops waiting, closes the connection (NatsStartup). */
  nats?: { stopWaiting(): Promise<void>; close(): Promise<void> }
  /** Exists only once NATS was connected and verified. */
  consumer?: { stop(): Promise<void> }
  app?: { close(): Promise<unknown> }
  /** The instance lock (ADR-0017); released after consuming has stopped. */
  lock?: { release(): Promise<void> }
  pool?: { end(): Promise<void> }
}

/**
 * Stops the service in order within the deadline (ADR-0015 rule 5) and resolves
 * to the exit code. Waiting for NATS stops first, so no consumer can start
 * later; consuming stops next, while the database and NATS are still open, so
 * the message in progress can commit and be acked; a message waiting for the
 * database is naked instead. The instance lock is released only after consuming
 * has stopped, so a rebuild cannot start while a message is processed. Also used, with cleanUpAfterFailedStart, after a
 * failed start: every step skips what was not opened. Each step reads `deps`
 * when it runs, so main.ts passes getters of what is open at that moment.
 */
export function shutdownSteps(deps: ShutdownDeps) {
  return [
    { name: 'nats startup', run: async () => deps.nats?.stopWaiting() },
    { name: 'consumer', run: async () => deps.consumer?.stop() },
    { name: 'http', run: async () => deps.app?.close() },
    { name: 'nats', run: async () => deps.nats?.close() },
    { name: 'instance lock', run: async () => deps.lock?.release() },
    { name: 'pool', run: async () => deps.pool?.end() },
  ]
}

export function shutdown(deps: ShutdownDeps, log: ShutdownLogger, deadlineMs?: number): Promise<number> {
  return runShutdown(shutdownSteps(deps), { log, ...(deadlineMs === undefined ? {} : { deadlineMs }) })
}
