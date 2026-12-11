import { jetstream } from '@nats-io/jetstream'
import { createPool, verifyNoPendingMigrations } from '@tt/db'
import { cleanUpAfterFailedStart } from '@tt/lifecycle'
import { startNatsInBackground, verifyConsumer, verifyStream, type ConsumeHandle, type NatsStartup } from '@tt/messaging'
import type { FastifyInstance } from 'fastify'
import type pg from 'pg'
import { pino } from 'pino'
import { createListQuarantine } from './application/quarantine.js'
import { createCountNotifications, createGetNotifications } from './application/read-notifications.js'
import { systemClock } from './clock.js'
import { loadConfig } from './config.js'
import { startNotificationConsumer } from './consumer.js'
import { MIGRATIONS_DIR } from './db/migrations.js'
import { createHealthChecks } from './health.js'
import { buildApp } from './http/app.js'
import { createGetMetrics } from './metrics.js'
import { shutdown, shutdownSteps, type ShutdownDeps } from './shutdown.js'

// Structured JSON logs. Config values are never logged: the database URL contains a password.
const log = pino({ base: { service: 'notification' } })

let pool: pg.Pool | undefined
let app: FastifyInstance | undefined
let nats: NatsStartup | undefined
// Started once NATS is connected and the stream and consumer are verified (ADR-0016 rule 4).
let consumer: ConsumeHandle | undefined
let closing = false

// Getters: each stop step sees what is open when it runs, not when the signal came.
const running: ShutdownDeps = {
  get nats() {
    return nats
  },
  get consumer() {
    return consumer
  },
  get app() {
    return app
  },
  get pool() {
    return pool
  },
}

/** Logs the error and exits with 1 after closing what was opened. */
async function failStart(err: unknown): Promise<never> {
  closing = true
  log.fatal({ err }, 'startup failed')
  // Under the same deadline as a shutdown (ADR-0015 rule 5).
  process.exit(await cleanUpAfterFailedStart(shutdownSteps(running), { log }))
}

const onSignal = (signal: NodeJS.Signals) => {
  if (closing) return
  closing = true
  log.info({ signal }, 'shutting down')
  void shutdown(running, log).then((code) => process.exit(code))
}
process.once('SIGINT', onSignal)
process.once('SIGTERM', onSignal)

try {
  const config = loadConfig()

  // Fail fast: the database must be reachable and up to date; the restart policy starts us again.
  const openPool = createPool(config.databaseUrl, log)
  pool = openPool
  await verifyNoPendingMigrations(openPool, MIGRATIONS_DIR)

  // No instance lock and no outbox (ADR-0019): the row lock per shipment makes two
  // instances safe, and the service publishes nothing.

  // Reads work before NATS is connected.
  app = await buildApp({
    getNotifications: createGetNotifications({ pool: openPool }),
    listQuarantine: createListQuarantine({ pool: openPool }),
    getMetrics: createGetMetrics({
      countNotifications: createCountNotifications({ pool: openPool }),
      nc: () => nats?.connection(),
    }),
    checks: createHealthChecks({ pool: openPool, nc: () => nats?.connection() }),
    logger: log,
  })
  await app.listen({ port: config.port, host: config.host })

  // NATS unreachable: wait. Stream or consumer missing or outdated: exit (ADR-0006, amendment 2026-12-04).
  nats = startNatsInBackground({
    url: config.natsUrl,
    name: 'notification-service',
    log,
    async verify(jsm) {
      await verifyStream(jsm)
      await verifyConsumer(jsm, 'notification')
    },
    async onReady(nc) {
      consumer = await startNotificationConsumer({ js: jetstream(nc), pool: openPool, log, clock: systemClock })
    },
  })
  nats.done.catch((err: unknown) => {
    if (!closing) void failStart(err)
  })
} catch (err) {
  // Fail fast: invalid configuration, the database unreachable or not migrated, or the port taken.
  await failStart(err)
}
