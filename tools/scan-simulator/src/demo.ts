// `pnpm demo`: waits until the three services are ready, runs the scenarios, then polls Tracking
// until every shipment shows its expected result or the timeout passes, and prints a report.

import { getJson, joinUrl, type Clock, type RetryPolicy } from './http.js'
import {
  runScenario,
  short,
  type RegisteredShipment,
  type RunResult,
  type ServiceUrls,
} from './run.js'
import { newRunId, planScenario, type ScenarioName } from './scenarios.js'

export type DemoOptions = {
  urls: ServiceUrls
  clock: Clock
  out: (line: string) => void
  retry: RetryPolicy
  delayMs: number
  lateDelayMs: number
  manyShipments: number
  readyTimeoutMs: number
  /** For all shipments together, counted from the end of the sending. */
  trackingTimeoutMs: number
  pollIntervalMs: number
  requestTimeoutMs?: number
  runId?: string
}

const DEMO_SCENARIOS: readonly ScenarioName[] = ['normal', 'duplicate', 'out-of-order', 'late', 'many']

type HistoryEvent = {
  status: string
  occurredAt: string
  facilityId: string | null
  isAnomaly: boolean
}

type Observed = {
  /** HTTP status of the last GET /tracking/:id, null if no response. */
  trackingStatus: number | null
  status?: string
  lastLocation?: string | null
  history: HistoryEvent[]
  afterDelivery?: number
  conflicts?: number
}

export type Check = { ok: boolean; text: string }

export function checkShipment(shipment: RegisteredShipment, observed: Observed): Check[] {
  const { expected } = shipment
  const shown = (value: unknown) => (value === undefined ? 'nothing' : String(value))
  return [
    {
      ok: observed.status === expected.status,
      text: `status ${expected.status} (got ${shown(observed.status)})`,
    },
    {
      ok: observed.history.length === expected.historyEntries,
      text: `history entries ${expected.historyEntries} (got ${observed.history.length})`,
    },
    {
      ok: observed.afterDelivery === expected.afterDeliveryAnomalies,
      text: `after-delivery anomalies ${expected.afterDeliveryAnomalies} (got ${shown(observed.afterDelivery)})`,
    },
  ]
}

/** The state is final for the check once status and history length match. */
function reachedExpected(shipment: RegisteredShipment, observed: Observed): boolean {
  return (
    observed.status === shipment.expected.status &&
    observed.history.length === shipment.expected.historyEntries
  )
}

async function observe(trackingUrl: string, shipmentId: string, timeoutMs?: number): Promise<Observed> {
  const base = joinUrl(trackingUrl, `/tracking/${shipmentId}`)
  const tracking = await getJson(base, timeoutMs)
  if (tracking.status !== 200) return { trackingStatus: tracking.status, history: [] }
  const body = tracking.body as { status?: string; lastLocation?: string | null }
  const history = await getJson(`${base}/history`, timeoutMs)
  const events = history.status === 200 ? ((history.body as { events?: HistoryEvent[] }).events ?? []) : []
  return {
    trackingStatus: tracking.status,
    status: body.status,
    lastLocation: body.lastLocation,
    history: events,
  }
}

async function addAnomalies(
  trackingUrl: string,
  shipmentId: string,
  observed: Observed,
  timeoutMs?: number,
): Promise<void> {
  const anomalies = await getJson(joinUrl(trackingUrl, `/tracking/${shipmentId}/anomalies`), timeoutMs)
  if (anomalies.status !== 200) return
  const body = anomalies.body as { afterDelivery?: unknown[]; conflicts?: unknown[] }
  observed.afterDelivery = body.afterDelivery?.length
  observed.conflicts = body.conflicts?.length
}

export async function waitForReady(options: DemoOptions): Promise<boolean> {
  const { clock, out } = options
  const services: [string, string][] = [
    ['Shipment', options.urls.shipment],
    ['Scan Ingestion', options.urls.scanIngestion],
    ['Tracking', options.urls.tracking],
  ]
  const deadline = clock.now() + options.readyTimeoutMs
  for (const [name, url] of services) {
    for (;;) {
      const result = await getJson(joinUrl(url, '/health/ready'), options.requestTimeoutMs)
      if (result.status === 200) {
        out(`✓ ${name} ready (${url})`)
        break
      }
      if (clock.now() >= deadline) {
        const got = result.status === null ? `no response (${result.error})` : String(result.status)
        out(`✗ ${name} not ready after ${options.readyTimeoutMs} ms (${url}/health/ready: ${got})`)
        return false
      }
      await clock.sleep(options.pollIntervalMs)
    }
  }
  return true
}

function printShipment(out: (line: string) => void, shipment: RegisteredShipment, observed: Observed, checks: Check[]): void {
  out('')
  out(`${shipment.key}  ${shipment.shipmentId}  ${shipment.trackingNumber}`)
  if (observed.status === undefined) {
    const got = observed.trackingStatus === null ? 'no response' : String(observed.trackingStatus)
    out(`  not visible in Tracking (GET /tracking: ${got})`)
  } else {
    out(`  status ${observed.status}, last location ${observed.lastLocation ?? '-'}`)
    out('  history:')
    for (const event of observed.history) {
      const anomaly = event.isAnomaly ? '  (anomaly)' : ''
      out(`    ${event.occurredAt}  ${event.status.padEnd(16)}  ${event.facilityId ?? '-'}${anomaly}`)
    }
    out(`  anomalies: after delivery ${observed.afterDelivery ?? '?'}, conflicts ${observed.conflicts ?? '?'}`)
  }
  for (const check of checks) out(`  ${check.ok ? '✓' : '✗'} ${check.text}`)
}

/** Returns the exit code: 0 if everything was sent and every expectation holds, otherwise 1. */
export async function runDemo(options: DemoOptions): Promise<number> {
  const { clock, out } = options
  if (!(await waitForReady(options))) return 1

  const runId = options.runId ?? newRunId(new Date(clock.now()))
  out(`Run ${runId}`)
  const results: RunResult[] = []
  for (const name of DEMO_SCENARIOS) {
    out('')
    out(`== ${name}`)
    const plan = planScenario(name, {
      runId,
      shipments: name === 'many' ? options.manyShipments : 1,
      lateDelayMs: options.lateDelayMs,
      now: new Date(clock.now()),
    })
    results.push(await runScenario(plan, { ...options }))
  }
  const sendFailures = results.reduce((sum, result) => sum + result.failures, 0)
  const shipments = results.flatMap((result) => result.shipments)

  out('')
  out(`Waiting for Tracking (at most ${options.trackingTimeoutMs} ms)…`)
  const deadline = clock.now() + options.trackingTimeoutMs
  const observed = new Map<string, Observed>()
  const pending = new Set(shipments)
  for (;;) {
    for (const shipment of [...pending]) {
      const state = await observe(options.urls.tracking, shipment.shipmentId, options.requestTimeoutMs)
      observed.set(shipment.shipmentId, state)
      if (reachedExpected(shipment, state)) pending.delete(shipment)
    }
    if (pending.size === 0 || clock.now() >= deadline) break
    await clock.sleep(options.pollIntervalMs)
  }

  let failedChecks = 0
  for (const shipment of shipments) {
    const state = observed.get(shipment.shipmentId) ?? { trackingStatus: null, history: [] }
    if (state.status !== undefined) {
      await addAnomalies(options.urls.tracking, shipment.shipmentId, state, options.requestTimeoutMs)
    }
    const checks = checkShipment(shipment, state)
    failedChecks += checks.filter((check) => !check.ok).length
    printShipment(out, shipment, state, checks)
  }

  out('')
  if (pending.size > 0) {
    out(`✗ timeout: ${pending.size} shipment(s) did not reach the expected state: ` +
      [...pending].map((shipment) => `${shipment.key} ${short(shipment.shipmentId)}`).join(', '))
  }
  if (sendFailures > 0) out(`✗ ${sendFailures} registration(s) or scan(s) were not accepted`)
  const ok = failedChecks === 0 && sendFailures === 0 && pending.size === 0
  out(ok
    ? `✓ all ${shipments.length} shipments as expected`
    : `✗ ${failedChecks} failed check(s) in ${shipments.length} shipments`)
  return ok ? 0 : 1
}
