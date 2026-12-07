import { jetstream, jetstreamManager, type JetStreamClient, type JetStreamManager } from '@nats-io/jetstream'
import { cleanUpAfterFailedStart, runShutdown, type ShutdownStep } from '@tt/lifecycle'
import { publishEvent, startNatsInBackground, verifyStream, type NatsStartup } from '@tt/messaging'
import type { FastifyInstance } from 'fastify'
import { pino } from 'pino'
import { createIngestScan } from './application/ingest-scan.js'
import { loadConfig } from './config.js'
import { createHealthChecks, STREAM_CHECK_TIMEOUT_MS } from './health.js'
import { buildApp } from './http/app.js'

// Structured JSON logs. Config values are never logged.
const log = pino({ base: { service: 'scan-ingestion' } })

let app: FastifyInstance | undefined
let nats: NatsStartup | undefined
// Set once NATS is connected and the stream is verified (ADR-0016 rule 4).
let js: JetStreamClient | undefined
let jsm: JetStreamManager | undefined
let closing = false

// ADR-0015 rule 5: HTTP first, so requests in progress can still publish.
function stopSteps(): ShutdownStep[] {
  return [
    { name: 'nats startup', run: async () => nats?.stopWaiting() },
    { name: 'http', run: async () => app?.close() },
    { name: 'nats', run: async () => nats?.close() },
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

  app = await buildApp({
    // Until NATS is connected and verified every scan gets 503 DEPENDENCY_UNAVAILABLE.
    ingestScan: createIngestScan({
      publish: (event, options) =>
        js ? publishEvent(js, event, options) : Promise.reject(new Error('Not connected to NATS yet.')),
    }),
    checks: createHealthChecks({ jsm: () => jsm }),
    logger: log,
  })
  await app.listen({ port: config.port, host: config.host })

  // NATS unreachable: wait. Stream missing: exit (ADR-0006, amendment 2026-12-04).
  nats = startNatsInBackground({
    url: config.natsUrl,
    name: 'scan-ingestion-service',
    log,
    verify: verifyStream,
    async onReady(nc) {
      jsm = await jetstreamManager(nc, { timeout: STREAM_CHECK_TIMEOUT_MS })
      js = jetstream(nc)
    },
  })
  nats.done.catch((err: unknown) => {
    if (!closing) void failStart(err)
  })
} catch (err) {
  // Fail fast: invalid configuration, or the port is taken.
  await failStart(err)
}
