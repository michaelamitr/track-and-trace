// Runs a scenario plan against the services: registers the shipments and sends the scans.
//
// Timeline. The 201 of POST /shipments carries no registration time, so each shipment's anchor
// is the simulator's clock right after the 201 plus ANCHOR_MARGIN_MS, rounded up to a whole
// second (covers a small clock difference between this host and the containers). Every scan's
// occurredAt is after the anchor, so shipment.registered stays first in the history (R2). A scan
// is sent only once its occurredAt is at least SEND_MARGIN_MS in the past, so receivedAt is
// never before occurredAt and no occurredAt is in the future.
//
// sla-resolved: its delivery is timed from the effective deadline that SLA Monitoring reports, read
// while waiting for the shipment to be BREACHED (step "wait-sla").

import {
  getJson,
  joinUrl,
  postWithRetry,
  type Clock,
  type RetryPolicy,
  type SendResult,
} from './http.js'
import { toIsoUtc, type Expectation, type PlannedScan, type ScenarioPlan } from './scenarios.js'

export const ANCHOR_MARGIN_MS = 2_000
export const SEND_MARGIN_MS = 2_000

export type ServiceUrls = {
  shipment: string
  scanIngestion: string
  tracking: string
  sla: string
  notification: string
}

export type RunOptions = {
  urls: ServiceUrls
  /** Pause between two sends. */
  delayMs: number
  retry: RetryPolicy
  clock: Clock
  out: (line: string) => void
  requestTimeoutMs?: number
  /** Limit of one "wait-sla" step (default 60 s). */
  slaTimeoutMs?: number
  /** Pause between two polls of GET /sla (default 500 ms). */
  pollIntervalMs?: number
}

export const DEFAULT_SLA_TIMEOUT_MS = 60_000
export const DEFAULT_POLL_INTERVAL_MS = 500

export type RegisteredShipment = {
  scenario: string
  key: string
  shipmentId: string
  trackingNumber: string
  /** Simulator clock right after the 201/200. */
  registeredAt: number
  /** Scans happen after this instant. */
  anchor: number
  /** Read from GET /sla by a "wait-sla" step. */
  effectiveDeadline?: number
  expected: Expectation
}

export type SentScan = {
  scenario: string
  eventId: string
  shipmentId: string
  type: string
  occurredAt: string
  /** Simulator clock when the first attempt was sent. */
  sentAt: number
  resend: boolean
  attempts: number
  status: number | null
}

export type RunResult = {
  scenario: string
  shipments: RegisteredShipment[]
  scans: SentScan[]
  /** Registrations and scans that did not end with 201/200 or 202. */
  failures: number
}

export const short = (id: string): string => id.slice(0, 8)

function statusText(result: SendResult): string {
  const status = result.status === null ? `no response (${result.error})` : String(result.status)
  return result.attempts > 1 ? `${status} after ${result.attempts} attempts` : status
}

export function anchorAfter(registeredAt: number): number {
  return Math.ceil((registeredAt + ANCHOR_MARGIN_MS) / 1000) * 1000
}

/** null when the scan is timed from an effective deadline that was not read. */
export function occurredAtOf(scan: PlannedScan, shipment: Pick<RegisteredShipment, 'anchor' | 'effectiveDeadline'>): number | null {
  const base = scan.relativeTo === 'anchor' ? shipment.anchor : shipment.effectiveDeadline
  return base === undefined ? null : base + scan.offsetSeconds * 1000
}

type SlaBody = { status?: string; effectiveDeadline?: string }

/** Polls GET /sla/:id until it shows `status` or the limit passes; returns the last answer. */
async function waitForSla(
  shipmentId: string,
  status: string,
  options: RunOptions,
): Promise<{ reached: boolean; body: SlaBody | null; httpStatus: number | null }> {
  const { clock } = options
  const deadline = clock.now() + (options.slaTimeoutMs ?? DEFAULT_SLA_TIMEOUT_MS)
  for (;;) {
    const result = await getJson(joinUrl(options.urls.sla, `/sla/${shipmentId}`), options.requestTimeoutMs)
    const body = result.status === 200 ? (result.body as SlaBody) : null
    if (body?.status === status) return { reached: true, body, httpStatus: result.status }
    if (clock.now() >= deadline) return { reached: false, body, httpStatus: result.status }
    await clock.sleep(options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS)
  }
}

export async function runScenario(plan: ScenarioPlan, options: RunOptions): Promise<RunResult> {
  const { clock, out } = options
  const label = plan.name.padEnd(12)
  const planned = new Map(plan.shipments.map((shipment) => [shipment.key, shipment]))
  const registered = new Map<string, RegisteredShipment>()
  const result: RunResult = { scenario: plan.name, shipments: [], scans: [], failures: 0 }
  const send = (url: string, body: unknown, what: string) =>
    postWithRetry(url, body, {
      retry: options.retry,
      clock,
      timeoutMs: options.requestTimeoutMs,
      onRetry: (notice) =>
        out(
          `${label} ${what}  ${notice.reason} → resend in ${notice.pauseMs} ms ` +
            `(attempt ${notice.attempt + 1}/${notice.maxAttempts})`,
        ),
    })

  let first = true
  for (const step of plan.steps) {
    if (!first && options.delayMs > 0) await clock.sleep(options.delayMs)
    first = false

    if (step.kind === 'pause') {
      out(`${label} pause ${step.ms} ms: ${step.reason}`)
      await clock.sleep(step.ms)
      continue
    }

    if (step.kind === 'register') {
      const shipment = planned.get(step.shipmentKey)
      if (!shipment) throw new Error(`Unknown shipment ${step.shipmentKey} in plan ${plan.name}`)
      const response = await send(
        joinUrl(options.urls.shipment, '/shipments'),
        shipment.registration,
        `register ${shipment.registration.orderReference}`,
      )
      const body = response.body as { shipmentId?: string; trackingNumber?: string } | null
      if ((response.status === 201 || response.status === 200) && body?.shipmentId) {
        const registeredAt = clock.now()
        const entry: RegisteredShipment = {
          scenario: plan.name,
          key: shipment.key,
          shipmentId: body.shipmentId,
          trackingNumber: body.trackingNumber ?? '?',
          registeredAt,
          anchor: anchorAfter(registeredAt),
          expected: shipment.expected,
        }
        registered.set(shipment.key, entry)
        result.shipments.push(entry)
        out(
          `${label} ship ${short(entry.shipmentId)}  REGISTER          ` +
            `${entry.trackingNumber} ${shipment.registration.orderReference}  ${statusText(response)}`,
        )
      } else {
        result.failures++
        out(
          `${label} register ${shipment.registration.orderReference} FAILED  ` +
            `${statusText(response)}  ${JSON.stringify(response.body)}`,
        )
      }
      continue
    }

    if (step.kind === 'wait-sla') {
      const shipment = registered.get(step.shipmentKey)
      if (!shipment) {
        result.failures++
        out(`${label} ${step.shipmentKey} wait for SLA ${step.status} skipped: shipment not registered`)
        continue
      }
      out(`${label} ship ${short(shipment.shipmentId)}  waiting for SLA ${step.status}…`)
      const waited = await waitForSla(shipment.shipmentId, step.status, options)
      const deadline = waited.body?.effectiveDeadline
      // Only once the status is reached: the delivery must come after the incident.
      if (waited.reached && deadline) shipment.effectiveDeadline = Date.parse(deadline)
      if (waited.reached) {
        out(`${label} ship ${short(shipment.shipmentId)}  SLA ${step.status}, effective deadline ${deadline}`)
      } else {
        result.failures++
        const got = waited.body?.status ?? (waited.httpStatus === null ? 'no response' : String(waited.httpStatus))
        out(`${label} ship ${short(shipment.shipmentId)}  SLA not ${step.status} in time (got ${got})  FAILED`)
      }
      continue
    }

    const { scan } = step
    const shipment = registered.get(scan.shipmentKey)
    if (!shipment) {
      result.failures++
      out(`${label} ${scan.shipmentKey} ${scan.type} skipped: shipment not registered`)
      continue
    }
    const occurredAtMs = occurredAtOf(scan, shipment)
    if (occurredAtMs === null) {
      result.failures++
      out(`${label} ship ${short(shipment.shipmentId)}  ${scan.type} skipped: effective deadline unknown`)
      continue
    }
    const waitMs = occurredAtMs + SEND_MARGIN_MS - clock.now()
    if (waitMs > 0) await clock.sleep(waitMs)

    const occurredAt = toIsoUtc(occurredAtMs)
    const what = `ship ${short(shipment.shipmentId)}  ${scan.type.padEnd(16)}  evt ${short(scan.eventId)}`
    const sentAt = clock.now()
    const response = await send(
      joinUrl(options.urls.scanIngestion, '/scans'),
      {
        eventId: scan.eventId,
        shipmentId: shipment.shipmentId,
        type: scan.type,
        occurredAt,
        facilityId: scan.facilityId,
        scannerId: scan.scannerId,
      },
      what,
    )
    result.scans.push({
      scenario: plan.name,
      eventId: scan.eventId,
      shipmentId: shipment.shipmentId,
      type: scan.type,
      occurredAt,
      sentAt,
      resend: step.resend,
      attempts: response.attempts,
      status: response.status,
    })
    if (response.status !== 202) result.failures++
    const note = step.resend ? '  (sent again, same eventId)' : ''
    const failed = response.status === 202 ? '' : `  FAILED ${JSON.stringify(response.body)}`
    out(`${label} ${what}  at ${occurredAt}  ${statusText(response)}${note}${failed}`)
  }
  return result
}
