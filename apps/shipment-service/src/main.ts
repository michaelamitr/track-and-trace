import { jetstream } from '@nats-io/jetstream'
import { createPool, verifyNoPendingMigrations } from '@tt/db'
import { cleanUpAfterFailedStart, runShutdown, type ShutdownStep } from '@tt/lifecycle'
import { startNatsInBackground, verifyStream, type NatsStartup } from '@tt/messaging'
import type { FastifyInstance } from 'fastify'
import type pg from 'pg'
import { pino } from 'pino'
import { createGetShipment } from './application/get-shipment.js'
import { createRegisterShipment } from './application/register-shipment.js'
import { loadConfig } from './config.js'
import { MIGRATIONS_DIR } from './db/migrations.js'
import { createHealthChecks } from './health.js'
import { buildApp } from './http/app.js'
import { startOutboxRelay, type OutboxRelay } from './outbox/relay.js'

// Structured JSON logs. Config values are never logged: the database URL contains a password.
const log = pino({ base: { service: 'shipment' } })

let pool: pg.Pool | undefined
let app: FastifyInstance | undefined
let nats: NatsStartup | undefined
// Started once NATS is connected and the stream is verified (ADR-0016 rule 4).
let relay: OutboxRelay | undefined
let closing = false

// ADR-0015 rule 5: the relay first, so its round can commit while the database and NATS are open.
// Waiting for NATS stops before, so no relay can start after its step.
function stopSteps(): ShutdownStep[] {
  return [
    { name: 'nats startup', run: async () => nats?.stopWaiting() },
    { name: 'outbox relay', run: async () => relay?.stop() },
    { name: 'http', run: async () => app?.close() },
    { name: 'nats', run: async () => nats?.close() },
    { name: 'pool', run: async () => pool?.end() },
  ]
}

/** Logs the error and exits with 1 after closing what was opened. */
async function failStart(err: unknown): Promise<never> {
  closing = true
  log.fatal({ err }, 'startup failed')
  // Under the same deadline as a shutdown (ADR-0015 rule 5).
  process.exit(await cleanUpAfterFailedStart(stopSteps(), { log }))
}

const shutdown = (signal: NodeJS.Signals) => {
  if (closing) return
  closing = true
  log.info({ signal }, 'shutting down')
  void runShutdown(stopSteps(), { log }).then((code) => process.exit(code))
}
process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)

try {
  const config = loadConfig()

  // Fail fast: the database must be reachable and up to date; the restart policy starts us again.
  const openPool = createPool(config.databaseUrl, log)
  pool = openPool
  await verifyNoPendingMigrations(openPool, MIGRATIONS_DIR)

  // Registrations are accepted before NATS is connected: their events wait in the outbox.
  app = await buildApp({
    registerShipment: createRegisterShipment({ pool: openPool }),
    getShipment: createGetShipment({ pool: openPool }),
    checks: createHealthChecks({ pool: openPool, nc: () => nats?.connection() }),
    logger: log,
  })
  await app.listen({ port: config.port, host: config.host })

  // NATS unreachable: wait. Stream missing: exit (ADR-0006, amendment 2026-12-04).
  nats = startNatsInBackground({
    url: config.natsUrl,
    name: 'shipment-service',
    log,
    verify: verifyStream,
    onReady(nc) {
      relay = startOutboxRelay({ pool: openPool, js: jetstream(nc), log: log.child({ component: 'outbox-relay' }) })
    },
  })
  nats.done.catch((err: unknown) => {
    if (!closing) void failStart(err)
  })
} catch (err) {
  // Fail fast: invalid configuration, the database unreachable or not migrated, or the port taken.
  await failStart(err)
}
