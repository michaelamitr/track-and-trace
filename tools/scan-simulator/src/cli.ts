// Entry point: `tsx src/cli.ts simulate <scenario> [options]` and `tsx src/cli.ts demo [options]`.
// Run through the root scripts `pnpm simulate …` and `pnpm demo …`.

import { parseArgs } from 'node:util'
import { DEFAULT_REQUEST_TIMEOUT_MS, DEFAULT_RETRY, realClock } from './http.js'
import { runDemo } from './demo.js'
import { runScenario, type ServiceUrls } from './run.js'
import { isScenarioName, newRunId, planScenario, SCENARIO_NAMES } from './scenarios.js'

const USAGE = `Usage:
  pnpm simulate <scenario> [options]     scenarios: ${SCENARIO_NAMES.join(', ')}
  pnpm demo [options]

Options:
  --shipments <n>       simulate: shipments in the scenario (default 1, many: 3)
  --many <n>            demo: shipments in the "many" scenario (default 3)
  --delay <ms>          pause between two sends (default 200)
  --late-delay <ms>     pause before the late scan of "late" (default 2000)
  --max-attempts <n>    attempts per request on 500, 503 or a network error (default ${DEFAULT_RETRY.maxAttempts})
  --timeout <s>         wait at most this long for readiness, for Tracking, SLA Monitoring and
                        Notification, and for an SLA status in sla-resolved (default 60)
  --shipment-url <url>        or SHIPMENT_URL        (default http://127.0.0.1:3001)
  --scan-ingestion-url <url>  or SCAN_INGESTION_URL  (default http://127.0.0.1:3002)
  --tracking-url <url>        or TRACKING_URL        (default http://127.0.0.1:3003)
  --sla-url <url>             or SLA_URL             (default http://127.0.0.1:3004)
  --notification-url <url>    or NOTIFICATION_URL    (default http://127.0.0.1:3005)

sla-breach and sla-resolved need a short SLA_GRACE_PERIOD in SLA Monitoring (compose: PT10S).
  -h, --help
`

function fail(message: string): never {
  console.error(`${message}\n\n${USAGE}`)
  process.exit(2)
}

function nonNegativeInt(name: string, value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < 0) fail(`--${name} must be a whole number ≥ 0, got "${value}"`)
  return parsed
}

function positiveInt(name: string, value: string | undefined, fallback: number): number {
  const parsed = nonNegativeInt(name, value, fallback)
  if (parsed < 1) fail(`--${name} must be at least 1`)
  return parsed
}

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      shipments: { type: 'string' },
      many: { type: 'string' },
      delay: { type: 'string' },
      'late-delay': { type: 'string' },
      'max-attempts': { type: 'string' },
      timeout: { type: 'string' },
      'shipment-url': { type: 'string' },
      'scan-ingestion-url': { type: 'string' },
      'tracking-url': { type: 'string' },
      'sla-url': { type: 'string' },
      'notification-url': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  })
  if (values.help) {
    console.log(USAGE)
    return 0
  }

  const urls: ServiceUrls = {
    shipment: values['shipment-url'] ?? process.env.SHIPMENT_URL ?? 'http://127.0.0.1:3001',
    scanIngestion:
      values['scan-ingestion-url'] ?? process.env.SCAN_INGESTION_URL ?? 'http://127.0.0.1:3002',
    tracking: values['tracking-url'] ?? process.env.TRACKING_URL ?? 'http://127.0.0.1:3003',
    sla: values['sla-url'] ?? process.env.SLA_URL ?? 'http://127.0.0.1:3004',
    notification: values['notification-url'] ?? process.env.NOTIFICATION_URL ?? 'http://127.0.0.1:3005',
  }
  const timeoutMs = positiveInt('timeout', values.timeout, 60) * 1000
  const common = {
    urls,
    clock: realClock,
    out: (line: string) => console.log(line),
    retry: { ...DEFAULT_RETRY, maxAttempts: positiveInt('max-attempts', values['max-attempts'], DEFAULT_RETRY.maxAttempts) },
    delayMs: nonNegativeInt('delay', values.delay, 200),
    requestTimeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
    slaTimeoutMs: timeoutMs,
    pollIntervalMs: 500,
  }
  const lateDelayMs = nonNegativeInt('late-delay', values['late-delay'], 2_000)

  const [command, scenario, ...rest] = positionals
  if (command === 'demo') {
    if (scenario !== undefined) fail(`demo takes no scenario, got "${scenario}"`)
    return runDemo({
      ...common,
      lateDelayMs,
      manyShipments: positiveInt('many', values.many, 3),
      readyTimeoutMs: timeoutMs,
      trackingTimeoutMs: timeoutMs,
      pollIntervalMs: 500,
    })
  }
  if (command !== 'simulate') fail(`Unknown command "${command ?? ''}"`)
  if (scenario === undefined || !isScenarioName(scenario)) fail(`Unknown scenario "${scenario ?? ''}"`)
  if (rest.length > 0) fail(`Unexpected arguments: ${rest.join(' ')}`)

  const runId = newRunId()
  const plan = planScenario(scenario, {
    runId,
    shipments: positiveInt('shipments', values.shipments, scenario === 'many' ? 3 : 1),
    lateDelayMs,
    now: new Date(),
  })
  console.log(`Run ${runId}, scenario ${scenario}`)
  const result = await runScenario(plan, common)
  console.log('')
  for (const shipment of result.shipments) {
    console.log(`${shipment.key}  ${shipment.shipmentId}  ${shipment.trackingNumber}  ` +
      `expected: ${shipment.expected.status}, ${shipment.expected.historyEntries} history entries, ` +
      `SLA ${shipment.expected.sla}`)
  }
  if (result.failures > 0) {
    console.log(`✗ ${result.failures} registration(s) or scan(s) were not accepted`)
    return 1
  }
  return 0
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code
  },
  (error: unknown) => {
    console.error(error instanceof Error ? (error.stack ?? error.message) : error)
    process.exitCode = 1
  },
)
