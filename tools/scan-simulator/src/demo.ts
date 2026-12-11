// `pnpm demo`: waits until the five services are ready, runs the scenarios, then polls Tracking,
// SLA Monitoring and Notification until every shipment shows its expected result or the timeout
// passes, and prints a report.

import { getJson, joinUrl, type Clock, type RetryPolicy } from './http.js'
import {
  runScenario,
  short,
  type RegisteredShipment,
  type RunResult,
  type ServiceUrls,
} from './run.js'
import { newRunId, planScenario, type Expectation, type ScenarioName } from './scenarios.js'

export type DemoOptions = {
  urls: ServiceUrls
  clock: Clock
  out: (line: string) => void
  retry: RetryPolicy
  delayMs: number
  lateDelayMs: number
  manyShipments: number
  readyTimeoutMs: number
  /** For all shipments together, counted from the end of the sending; also the limit of a "wait-sla" step. */
  trackingTimeoutMs: number
  pollIntervalMs: number
  requestTimeoutMs?: number
  runId?: string
}

const DEMO_SCENARIOS: readonly ScenarioName[] = [
  'normal',
  'duplicate',
  'out-of-order',
  'late',
  'many',
  'sla-breach',
  'sla-resolved',
]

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
  /** GET /sla/:id: HTTP status, SLA status and the incident's reason. */
  slaHttpStatus?: number | null
  sla?: string
  slaReason?: string | null
  /** GET /notifications/:id: HTTP status and the notifications; undefined if not 200. */
  notificationHttpStatus?: number | null
  notifications?: ObservedNotification[]
}

type ObservedNotification = { type: string; status: string }

/** Exactly one SENT notification of each expected type, and no other notification. */
function notificationsAsExpected(expected: Expectation['notifications'], got: ObservedNotification[] | undefined): boolean {
  return (
    got !== undefined &&
    got.length === expected.length &&
    expected.every((type) => got.filter((n) => n.type === type && n.status === 'SENT').length === 1)
  )
}

function describeNotifications(observed: Observed): string {
  if (observed.notifications === undefined) {
    return observed.notificationHttpStatus == null ? 'no response' : String(observed.notificationHttpStatus)
  }
  if (observed.notifications.length === 0) return 'none'
  return observed.notifications.map((n) => `${n.type} ${n.status}`).join(', ')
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
    {
      ok: observed.sla === expected.sla,
      text: `SLA ${expected.sla} (got ${shown(observed.sla)})`,
    },
    ...(expected.slaReason
      ? [
          {
            ok: observed.slaReason === expected.slaReason,
            text: `SLA reason ${expected.slaReason} (got ${shown(observed.slaReason ?? undefined)})`,
          },
        ]
      : []),
    {
      ok: notificationsAsExpected(expected.notifications, observed.notifications),
      text: `notifications ${expected.notifications.join(' + ')}, each SENT once (got ${describeNotifications(observed)})`,
    },
  ]
}

/** The state is final for the check once status and history length match. */
function reachedExpected(shipment: RegisteredShipment, observed: Observed): boolean {
  return (
    observed.status === shipment.expected.status &&
    observed.history.length === shipment.expected.historyEntries &&
    observed.sla === shipment.expected.sla &&
    notificationsAsExpected(shipment.expected.notifications, observed.notifications)
  )
}

async function observeSla(slaUrl: string, shipmentId: string, timeoutMs?: number) {
  const sla = await getJson(joinUrl(slaUrl, `/sla/${shipmentId}`), timeoutMs)
  const body = sla.status === 200 ? (sla.body as { status?: string; incident?: { reason?: string } | null }) : null
  return { slaHttpStatus: sla.status, sla: body?.status, slaReason: body?.incident?.reason ?? null }
}

async function observeNotifications(notificationUrl: string, shipmentId: string, timeoutMs?: number) {
  const result = await getJson(joinUrl(notificationUrl, `/notifications/${shipmentId}`), timeoutMs)
  const body = result.status === 200 ? (result.body as { notifications?: ObservedNotification[] }) : null
  return { notificationHttpStatus: result.status, notifications: body?.notifications }
}

async function observe(urls: ServiceUrls, shipmentId: string, timeoutMs?: number): Promise<Observed> {
  const sla = {
    ...(await observeSla(urls.sla, shipmentId, timeoutMs)),
    ...(await observeNotifications(urls.notification, shipmentId, timeoutMs)),
  }
  const base = joinUrl(urls.tracking, `/tracking/${shipmentId}`)
  const tracking = await getJson(base, timeoutMs)
  if (tracking.status !== 200) return { trackingStatus: tracking.status, history: [], ...sla }
  const body = tracking.body as { status?: string; lastLocation?: string | null }
  const history = await getJson(`${base}/history`, timeoutMs)
  const events = history.status === 200 ? ((history.body as { events?: HistoryEvent[] }).events ?? []) : []
  return {
    trackingStatus: tracking.status,
    status: body.status,
    lastLocation: body.lastLocation,
    history: events,
    ...sla,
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
    ['SLA Monitoring', options.urls.sla],
    ['Notification', options.urls.notification],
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
  if (observed.sla === undefined) {
    const got = observed.slaHttpStatus == null ? 'no response' : String(observed.slaHttpStatus)
    out(`  SLA: not visible in SLA Monitoring (GET /sla: ${got})`)
  } else {
    out(`  SLA: ${observed.sla}${observed.slaReason ? ` (${observed.slaReason})` : ''}`)
  }
  out(`  notifications: ${describeNotifications(observed)}`)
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
    results.push(await runScenario(plan, { ...options, slaTimeoutMs: options.trackingTimeoutMs }))
  }
  const sendFailures = results.reduce((sum, result) => sum + result.failures, 0)
  const shipments = results.flatMap((result) => result.shipments)

  out('')
  out(`Waiting for Tracking, SLA Monitoring and Notification (at most ${options.trackingTimeoutMs} ms)…`)
  const deadline = clock.now() + options.trackingTimeoutMs
  const observed = new Map<string, Observed>()
  const pending = new Set(shipments)
  for (;;) {
    for (const shipment of [...pending]) {
      const state = await observe(options.urls, shipment.shipmentId, options.requestTimeoutMs)
      observed.set(shipment.shipmentId, state)
      if (reachedExpected(shipment, state)) pending.delete(shipment)
    }
    if (pending.size === 0 || clock.now() >= deadline) break
    await clock.sleep(options.pollIntervalMs)
  }

  let failedChecks = 0
  for (const shipment of shipments) {
    const state: Observed = observed.get(shipment.shipmentId) ?? { trackingStatus: null, history: [] }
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
