import { jetstream } from '@nats-io/jetstream'
import { createPool, verifyNoPendingMigrations } from '@tt/db'
import { cleanUpAfterFailedStart } from '@tt/lifecycle'
import { startNatsInBackground, verifyConsumer, verifyStream, type ConsumeHandle, type NatsStartup } from '@tt/messaging'
import type { FastifyInstance } from 'fastify'
import type pg from 'pg'
import { pino } from 'pino'
import { createListQuarantine } from './application/quarantine.js'
import {
  createGetAnomalies,
  createGetHistory,
  createGetTracking,
  createIsRebuilding,
} from './application/read-tracking.js'
import { loadConfig } from './config.js'
import { startTrackingConsumer } from './consumer.js'
import { MIGRATIONS_DIR } from './db/migrations.js'
import { createHealthChecks } from './health.js'
import { buildApp } from './http/app.js'
import { holdInstanceLock, type InstanceLock } from './instance-lock.js'
import { verifyDatabaseNotLost } from './lost-database.js'
import { createGetMetrics } from './metrics.js'
import { shutdown, shutdownSteps, type ShutdownDeps } from './shutdown.js'

// Structured JSON logs. Config values are never logged: the database URL contains a password.
const log = pino({ base: { service: 'tracking' } })

let pool: pg.Pool | undefined
// Held for the whole life of the process on its own connection (ADR-0017 R2).
let lock: InstanceLock | undefined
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
  get lock() {
    return lock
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

/**
 * Postgres answered after the lock connection was lost, but another process
 * (a rebuild or a second instance) took the lock meanwhile: stop everything
 * and exit with 1.
 */
async function failRunning(err: Error): Promise<void> {
  if (closing) return
  closing = true
  log.fatal({ err }, err.message)
  await shutdown(running, log)
  process.exit(1)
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

  // Only one holder: this service or a rebuild; also the single instance of ADR-0014.
  // Held by another process: "Tracking is already running or a rebuild is in progress", exit 1.
  const heldLock = await holdInstanceLock({
    connectionString: config.databaseUrl,
    log,
    onTakenByOther: (err) => void failRunning(err),
  })
  lock = heldLock

  // Reads work before NATS is connected; new events wait in the stream.
  app = await buildApp({
    getTracking: createGetTracking({ pool: openPool }),
    getHistory: createGetHistory({ pool: openPool }),
    getAnomalies: createGetAnomalies({ pool: openPool }),
    listQuarantine: createListQuarantine({ pool: openPool }),
    getMetrics: createGetMetrics({ isRebuilding: createIsRebuilding({ pool: openPool }), nc: () => nats?.connection() }),
    checks: createHealthChecks({ pool: openPool, nc: () => nats?.connection() }),
    logger: log,
  })
  await app.listen({ port: config.port, host: config.host })

  // NATS unreachable: wait. Stream or consumer missing or outdated: exit (ADR-0006, amendment 2026-12-04).
  // The database empty although the consumer has acked deliveries: exit (ADR-0017 R8).
  nats = startNatsInBackground({
    url: config.natsUrl,
    name: 'tracking-service',
    log,
    async verify(jsm) {
      await verifyStream(jsm)
      await verifyConsumer(jsm, 'tracking')
      await verifyDatabaseNotLost({ pool: openPool, jsm })
    },
    async onReady(nc) {
      consumer = await startTrackingConsumer({
        js: jetstream(nc),
        pool: openPool,
        log,
        // Fetching pauses while the lock connection is lost (ADR-0017 R2).
        whenLockHeld: () => heldLock.whenHeld(),
      })
    },
  })
  nats.done.catch((err: unknown) => {
    if (!closing) void failStart(err)
  })
} catch (err) {
  // Fail fast: invalid configuration, the database unreachable or not migrated, the lock held, or the port taken.
  await failStart(err)
}
