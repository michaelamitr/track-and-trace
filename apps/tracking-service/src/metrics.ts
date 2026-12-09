import { jetstreamManager } from '@nats-io/jetstream'
import type { NatsConnection } from '@nats-io/transport-node'
import { DatabaseUnavailableError } from '@tt/db'
import { LOGISTICS_STREAM } from '@tt/messaging'
import type { IsRebuilding } from './application/read-tracking.js'

// GET /metrics (ADR-0017 R7, assignment 15.2): operational values asked for at
// request time. More fields can be added later without changing these.

export const CONSUMER_INFO_TIMEOUT_MS = 1_000

/** The backlog of the "tracking" consumer, from the consumer info of NATS. */
export type ConsumerMetrics = {
  name: string
  /** Messages not yet delivered to the consumer (num_pending). */
  pending: number
  /** Delivered, not yet acked (num_ack_pending). */
  ackPending: number
  /** Messages delivered more than once (num_redelivered). */
  redelivered: number
}

/** `rebuilding` is null when the marker cannot be read; `consumer` is null when NATS does not answer. */
export type Metrics = { rebuilding: boolean | null; consumer: ConsumerMetrics | null }

export type GetMetrics = () => Promise<Metrics>

/** null when NATS is not connected (yet) or does not answer within `timeoutMs`. */
export async function readConsumerMetrics(
  nc: NatsConnection | undefined,
  timeoutMs = CONSUMER_INFO_TIMEOUT_MS,
): Promise<ConsumerMetrics | null> {
  if (!nc || nc.isClosed()) return null
  let timer: NodeJS.Timeout | undefined
  try {
    const asked = (async () => {
      const jsm = await jetstreamManager(nc, { timeout: timeoutMs, checkAPI: false })
      return jsm.consumers.info(LOGISTICS_STREAM.name, 'tracking')
    })()
    // Settled later when the timeout wins; must not be unhandled.
    asked.catch(() => {})
    const info = await Promise.race([
      asked,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`No consumer info within ${timeoutMs} ms`)), timeoutMs)
      }),
    ])
    return {
      name: info.name,
      pending: info.num_pending,
      ackPending: info.num_ack_pending,
      redelivered: info.num_redelivered,
    }
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/**
 * `rebuilding` from the database, `consumer` from NATS, asked in parallel. The
 * backlog matters most during a database outage, so an unavailable database
 * (or a statement over its time limit) gives `rebuilding: null`, not an error.
 * Any other error still fails the request.
 */
export function createGetMetrics(deps: {
  isRebuilding: IsRebuilding
  nc: () => NatsConnection | undefined
  timeoutMs?: number
}): GetMetrics {
  return async function getMetrics() {
    const [rebuilding, consumer] = await Promise.all([
      readRebuilding(deps.isRebuilding),
      readConsumerMetrics(deps.nc(), deps.timeoutMs),
    ])
    return { rebuilding, consumer }
  }
}

async function readRebuilding(isRebuilding: IsRebuilding): Promise<boolean | null> {
  try {
    return await isRebuilding()
  } catch (err) {
    if (err instanceof DatabaseUnavailableError) return null
    throw err
  }
}
