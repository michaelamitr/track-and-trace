import type { JetStreamManager } from '@nats-io/jetstream'
import type { HealthCheck } from '@tt/http'
import { verifyStream } from '@tt/messaging'

export type ScanIngestionHealthChecks = { nats: HealthCheck }

/**
 * Time limit of one JetStream request of the readiness check; below the 2 s of
 * the health routes, so a slow answer counts as failed, not as a timeout.
 */
export const STREAM_CHECK_TIMEOUT_MS = 1_000

/**
 * JetStream answers for our stream (ADR-0012, amendment 2026-12-04): a round
 * trip to the server is not enough, because JetStream may not accept publishes
 * yet or the stream may be missing. `jsm` is undefined until the service is
 * connected to NATS; create it with timeout STREAM_CHECK_TIMEOUT_MS. No database.
 */
export function createHealthChecks(deps: { jsm: () => JetStreamManager | undefined }): ScanIngestionHealthChecks {
  return {
    nats: async () => {
      const jsm = deps.jsm()
      if (!jsm) throw new Error('Not connected to NATS yet.')
      await verifyStream(jsm)
    },
  }
}
