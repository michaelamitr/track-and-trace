import { jetstreamManager } from '@nats-io/jetstream'
import type { NatsConnection } from '@nats-io/transport-node'
import { DatabaseUnavailableError } from '@tt/db'
import { LOGISTICS_STREAM } from '@tt/messaging'
import type { CountNotifications } from './application/read-notifications.js'
import type { NotificationCounts } from './db/notifications.js'

// GET /metrics (assignment 15.2), as in Tracking and SLA: values asked for at request time.

export const CONSUMER_NAME = 'notification'
export const CONSUMER_INFO_TIMEOUT_MS = 1_000

export type ConsumerMetrics = {
  name: string
  /** Messages not yet delivered to the consumer (num_pending). */
  pending: number
  /** Delivered, not yet acked (num_ack_pending). */
  ackPending: number
  /** Messages delivered more than once (num_redelivered). */
  redelivered: number
}

/** `consumer` is null when NATS does not answer; `notifications` is null when the database does not. */
export type Metrics = { consumer: ConsumerMetrics | null; notifications: NotificationCounts | null }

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
      return jsm.consumers.info(LOGISTICS_STREAM.name, CONSUMER_NAME)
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
 * `consumer` from NATS and `notifications` from the database, asked in
 * parallel. An unavailable database gives `notifications: null`, not an error;
 * any other error still fails the request. Never 503 because of NATS.
 */
export function createGetMetrics(deps: {
  countNotifications: CountNotifications
  nc: () => NatsConnection | undefined
  timeoutMs?: number
}): GetMetrics {
  return async function getMetrics() {
    const [consumer, notifications] = await Promise.all([
      readConsumerMetrics(deps.nc(), deps.timeoutMs),
      readNotifications(deps.countNotifications),
    ])
    return { consumer, notifications }
  }
}

async function readNotifications(count: CountNotifications): Promise<NotificationCounts | null> {
  try {
    return await count()
  } catch (err) {
    if (err instanceof DatabaseUnavailableError) return null
    throw err
  }
}
