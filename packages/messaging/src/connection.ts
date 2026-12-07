import { connect, type ConnectionOptions, type NatsConnection } from '@nats-io/transport-node'

export type NatsLogger = {
  info(obj: object, msg?: string): void
  warn(obj: object, msg?: string): void
}

export type ConnectNatsOptions = Omit<ConnectionOptions, 'servers'> & {
  /**
   * Logs every loss of the connection once (warn) and its return once (info),
   * however long the outage lasts (ADR-0016).
   */
  log?: NatsLogger
}

/**
 * Connects to NATS; rejects if the server cannot be reached now. The other
 * `options` are passed to the client; long-running services should set
 * `maxReconnectAttempts: -1`, because the client default (10 attempts) gives
 * up for good after a short outage.
 */
export async function connectNats(
  url: string = process.env.NATS_URL ?? 'nats://localhost:4222',
  options: ConnectNatsOptions = {},
): Promise<NatsConnection> {
  const { log, ...clientOptions } = options
  const nc = await connect({ ...clientOptions, servers: url })
  if (log) void logConnectionChanges(nc, log)
  return nc
}

/**
 * The client reports one "disconnect" when the connection is lost and one
 * "reconnect" when it is back; the attempts in between ("reconnecting") are
 * not logged, so a long outage gives two lines.
 */
async function logConnectionChanges(nc: NatsConnection, log: NatsLogger): Promise<void> {
  try {
    for await (const status of nc.status()) {
      if (status.type === 'disconnect') log.warn({ server: status.server }, 'NATS connection lost')
      else if (status.type === 'reconnect') log.info({ server: status.server }, 'NATS connection restored')
    }
  } catch {
    // The iterator ends with the connection; nothing to log.
  }
}

export type CloseLogger = { warn(obj: object, msg?: string): void }

/**
 * Closes the connection for a shutdown and never rejects. Tries drain() first,
 * so pending messages are flushed; if NATS is unavailable drain() fails or
 * waits for the reconnect, so after `drainTimeoutMs` the connection is closed
 * without it (ADR-0015 rule 5).
 */
export async function closeNats(
  nc: NatsConnection,
  options: { log?: CloseLogger; drainTimeoutMs?: number } = {},
): Promise<void> {
  if (nc.isClosed()) return
  const drainTimeoutMs = options.drainTimeoutMs ?? 2_000
  let timer: NodeJS.Timeout | undefined
  try {
    const drained = nc.drain()
    // Settled later by close() when the timeout wins; must not be unhandled.
    drained.catch(() => {})
    await Promise.race([
      drained,
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`NATS drain did not finish within ${drainTimeoutMs} ms`)), drainTimeoutMs)
      }),
    ])
  } catch (err) {
    options.log?.warn({ err }, 'NATS drain failed, closing the connection')
    try {
      await nc.close()
    } catch (closeErr) {
      options.log?.warn({ err: closeErr }, 'closing the NATS connection failed')
    }
  } finally {
    clearTimeout(timer)
  }
}
