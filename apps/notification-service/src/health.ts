import type { NatsConnection } from '@nats-io/transport-node'
import type { HealthCheck } from '@tt/http'
import type pg from 'pg'

export type NotificationHealthChecks = { database: HealthCheck; nats: HealthCheck }

/**
 * A database query works; the NATS connection is up (rtt() throws while
 * disconnected). `nc` is undefined until the service is connected to NATS and
 * has verified the stream and its consumer (ADR-0016).
 */
export function createHealthChecks(deps: {
  pool: pg.Pool
  nc: () => NatsConnection | undefined
}): NotificationHealthChecks {
  return {
    database: () => deps.pool.query('SELECT 1'),
    nats: async () => {
      const nc = deps.nc()
      if (!nc) throw new Error('Not connected to NATS yet.')
      await nc.rtt()
    },
  }
}
