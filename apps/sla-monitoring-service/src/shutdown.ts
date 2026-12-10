import { runShutdown, type ShutdownLogger } from '@tt/lifecycle'

export type ShutdownDeps = {
  /** The background NATS startup: stops waiting, closes the connection (NatsStartup). */
  nats?: { stopWaiting(): Promise<void>; close(): Promise<void> }
  /** The deadline scheduler. */
  scheduler?: { stop(): Promise<void> }
  /** Exists only once NATS was connected and verified. */
  consumer?: { stop(): Promise<void> }
  /** The outbox relay; exists only once NATS was connected and verified. */
  relay?: { stop(): Promise<void> }
  app?: { close(): Promise<unknown> }
  pool?: { end(): Promise<void> }
}

/**
 * Stops the service in order within the deadline (ADR-0015 rule 5) and resolves
 * to the exit code. Waiting for NATS stops first, so no consumer or relay can
 * start later; then the scheduler and the consumer, each letting its
 * transaction in progress commit (a message waiting for the database is naked);
 * then the relay, whose round can still publish what they wrote; then HTTP, NATS
 * and the pool. Also used after a failed start: every step skips what was not
 * opened. Each step reads `deps` when it runs.
 */
export function shutdownSteps(deps: ShutdownDeps) {
  return [
    { name: 'nats startup', run: async () => deps.nats?.stopWaiting() },
    { name: 'scheduler', run: async () => deps.scheduler?.stop() },
    { name: 'consumer', run: async () => deps.consumer?.stop() },
    { name: 'outbox relay', run: async () => deps.relay?.stop() },
    { name: 'http', run: async () => deps.app?.close() },
    { name: 'nats', run: async () => deps.nats?.close() },
    { name: 'pool', run: async () => deps.pool?.end() },
  ]
}

export function shutdown(deps: ShutdownDeps, log: ShutdownLogger, deadlineMs?: number): Promise<number> {
  return runShutdown(shutdownSteps(deps), { log, ...(deadlineMs === undefined ? {} : { deadlineMs }) })
}
