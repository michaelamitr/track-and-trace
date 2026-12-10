import { jetstream } from '@nats-io/jetstream'
import { createPool, verifyNoPendingMigrations } from '@tt/db'
import { cleanUpAfterFailedStart } from '@tt/lifecycle'
import { startNatsInBackground, verifyConsumer, verifyStream, type ConsumeHandle, type NatsStartup } from '@tt/messaging'
import { startOutboxRelay, type OutboxRelay } from '@tt/outbox'
import type { FastifyInstance } from 'fastify'
import type pg from 'pg'
import { pino } from 'pino'
import { createListQuarantine } from './application/quarantine.js'
import { createCountIncidents, createGetSla } from './application/read-sla.js'
import { CatchUpGate, watchConnection } from './catch-up.js'
import { systemClock } from './clock.js'
import { loadConfig } from './config.js'
import { startSlaConsumer } from './consumer.js'
import { MIGRATIONS_DIR } from './db/migrations.js'
import { createHealthChecks } from './health.js'
import { buildApp } from './http/app.js'
import { createGetMetrics } from './metrics.js'
import { createDeadlineScheduler } from './scheduler.js'
import { shutdown, shutdownSteps, type ShutdownDeps } from './shutdown.js'

// Structured JSON logs. Config values are never logged: the database URL contains a password.
const log = pino({ base: { service: 'sla-monitoring' } })

let pool: pg.Pool | undefined
let app: FastifyInstance | undefined
let nats: NatsStartup | undefined
let scheduler: { stop(): Promise<void> } | undefined
// Started once NATS is connected and the stream and consumer are verified (ADR-0016 rule 4).
let consumer: ConsumeHandle | undefined
let relay: OutboxRelay | undefined
let closing = false

// Getters: each stop step sees what is open when it runs, not when the signal came.
const running: ShutdownDeps = {
  get nats() {
    return nats
  },
  get scheduler() {
    return scheduler
  },
  get consumer() {
    return consumer
  },
  get relay() {
    return relay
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

  // No instance lock (ADR-0018): every write is safe with two instances.
  const gate = new CatchUpGate()

  // Reads work before NATS is connected.
  app = await buildApp({
    getSla: createGetSla({ pool: openPool }),
    listQuarantine: createListQuarantine({ pool: openPool }),
    getMetrics: createGetMetrics({ countIncidents: createCountIncidents({ pool: openPool }), nc: () => nats?.connection() }),
    checks: createHealthChecks({ pool: openPool, nc: () => nats?.connection() }),
    logger: log,
  })
  await app.listen({ port: config.port, host: config.host })

  // Skips its rounds until the consumer has caught up with the stream (S2).
  scheduler = createDeadlineScheduler({
    pool: openPool,
    clock: systemClock,
    isCaughtUp: () => gate.caughtUp,
    log: log.child({ component: 'deadline-scheduler' }),
  }).start(config.checkIntervalMs)

  // NATS unreachable: wait. Stream or consumer missing or outdated: exit (ADR-0006, amendment 2026-12-04).
  nats = startNatsInBackground({
    url: config.natsUrl,
    name: 'sla-monitoring-service',
    log,
    async verify(jsm) {
      await verifyStream(jsm)
      await verifyConsumer(jsm, 'sla-monitoring')
    },
    async onReady(nc) {
      const js = jetstream(nc)
      consumer = await startSlaConsumer({
        js,
        pool: openPool,
        log,
        gate,
        gracePeriodMs: config.gracePeriodMs,
        clock: systemClock,
      })
      relay = startOutboxRelay({ pool: openPool, js, log: log.child({ component: 'outbox-relay' }) })
      // A lost connection pauses the scheduler until the consumer is idle again after the reconnect.
      watchConnection(nc, gate)
    },
  })
  nats.done.catch((err: unknown) => {
    if (!closing) void failStart(err)
  })
} catch (err) {
  // Fail fast: invalid configuration, the database unreachable or not migrated, or the port taken.
  await failStart(err)
}
