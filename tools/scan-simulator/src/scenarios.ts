// Scenario planning: what is sent and in which order. Pure, no HTTP and no clock reads, so the
// tests can check the plans directly. Scan times are offsets from the shipment's anchor, which is
// only known after the registration, or (sla-resolved) from its effective deadline, which is read
// from SLA Monitoring (see run.ts).

import { randomUUID as nodeRandomUUID } from 'node:crypto'

export const SCAN_TYPES = ['ACCEPTED', 'ARRIVED_AT_HUB', 'OUT_FOR_DELIVERY', 'DELIVERED'] as const
export type ScanType = (typeof SCAN_TYPES)[number]

export const SCENARIO_NAMES = ['normal', 'duplicate', 'out-of-order', 'late', 'many', 'sla-breach', 'sla-resolved'] as const
export type ScenarioName = (typeof SCENARIO_NAMES)[number]

export function isScenarioName(value: string): value is ScenarioName {
  return (SCENARIO_NAMES as readonly string[]).includes(value)
}

/** Body of POST /shipments. */
export type Registration = {
  orderReference: string
  originFacilityId: string
  destination: string
  recipientId: string
  expectedDeliveryAt: string
}

export type SlaStatus = 'MET' | 'BREACHED' | 'RESOLVED'

export type NotificationType = 'DELIVERED' | 'SLA_BREACHED'

/** What Tracking, SLA Monitoring and Notification must show for the shipment once all its events are processed. */
export type Expectation = {
  status: 'DELIVERED' | 'REGISTERED'
  historyEntries: number
  afterDeliveryAnomalies: number
  /** GET /sla/:id status (AC-08, AC-09). */
  sla: SlaStatus
  /** The incident's reason, when one is expected. */
  slaReason?: 'NOT_DELIVERED_IN_TIME'
  /** GET /notifications/:id: exactly one SENT notification of each of these types and nothing else (AC-02, AC-08). */
  notifications: readonly NotificationType[]
}

export type PlannedShipment = {
  /** Local name within the run, e.g. "many-2"; the shipmentId comes from the Shipment service. */
  key: string
  registration: Registration
  expected: Expectation
}

/**
 * One physical scan. Its eventId is assigned once, here; every resend of the scan (a duplicate
 * or a retry) sends this same object, so the eventId and the content never change.
 */
export type PlannedScan = {
  readonly eventId: string
  readonly shipmentKey: string
  readonly type: ScanType
  /**
   * What offsetSeconds counts from: the shipment's anchor (offset always > 0), or its effective
   * deadline as SLA Monitoring reports it (sla-resolved; the offset is negative).
   */
  readonly relativeTo: 'anchor' | 'effectiveDeadline'
  /** Whole seconds after `relativeTo`. */
  readonly offsetSeconds: number
  readonly facilityId: string
  readonly scannerId: string
}

export type Step =
  | { kind: 'register'; shipmentKey: string }
  | { kind: 'scan'; scan: PlannedScan; resend: boolean }
  | { kind: 'pause'; ms: number; reason: string }
  /** Poll GET /sla/:id until it shows `status` (with a limit); also reads the effective deadline. */
  | { kind: 'wait-sla'; shipmentKey: string; status: SlaStatus }

export type ScenarioPlan = {
  name: ScenarioName
  shipments: PlannedShipment[]
  steps: Step[]
}

export type PlanOptions = {
  /** Makes orderReference unique per run. */
  runId: string
  shipments: number
  /** Pause between DELIVERED and the late scan (scenario `late`). */
  lateDelayMs: number
  /** Used only for expectedDeliveryAt. */
  now: Date
  randomUUID?: () => string
}

/** Seconds after the anchor. The late scan happened between the hub and out-for-delivery scans. */
export const SCAN_OFFSET_SECONDS: Record<ScanType, number> = {
  ACCEPTED: 1,
  ARRIVED_AT_HUB: 3,
  OUT_FOR_DELIVERY: 5,
  DELIVERED: 7,
}
export const LATE_SCAN_OFFSET_SECONDS = 4
/** sla-resolved: the delivery happened this long before the effective deadline (late data, on time). */
export const SLA_RESOLVED_DELIVERY_OFFSET_SECONDS = -5

const SCAN_PLACES: Record<ScanType, { facilityId: string; scannerId: string }> = {
  ACCEPTED: { facilityId: 'PRG-HUB-01', scannerId: 'PRG-SCANNER-03' },
  ARRIVED_AT_HUB: { facilityId: 'DEPOT-BRNO', scannerId: 'SCANNER-17' },
  OUT_FOR_DELIVERY: { facilityId: 'DEPOT-BRNO', scannerId: 'SCANNER-21' },
  DELIVERED: { facilityId: 'COURIER-BRNO-07', scannerId: 'HANDHELD-07' },
}
const LATE_SCAN_PLACE = { facilityId: 'DEPOT-BRNO-SORTER', scannerId: 'SORTER-02' }

/** shipment.registered + the four scans. */
const NORMAL_HISTORY_ENTRIES = 1 + SCAN_TYPES.length

const EXPECTED_DELIVERY_DAYS = 3

export function newRunId(now: Date = new Date()): string {
  const random = nodeRandomUUID().slice(0, 4)
  return `${now.getTime().toString(36)}${random}`
}

/** ISO 8601 UTC with Z; whole seconds without milliseconds, like the API examples. */
export function toIsoUtc(epochMs: number): string {
  return new Date(epochMs).toISOString().replace('.000Z', 'Z')
}

function expectedDeliveryAt(now: Date): string {
  const hour = 60 * 60 * 1000
  const inDays = now.getTime() + EXPECTED_DELIVERY_DAYS * 24 * hour
  return toIsoUtc(Math.ceil(inDays / hour) * hour)
}

/** The SLA scenarios: now, in whole seconds, so the deadline passes during the run. */
function dueNow(now: Date): string {
  return toIsoUtc(Math.floor(now.getTime() / 1000) * 1000)
}

const DELIVERED_ONLY: readonly NotificationType[] = ['DELIVERED']

const EXPECTATIONS: Record<ScenarioName, Expectation> = {
  normal: { status: 'DELIVERED', historyEntries: NORMAL_HISTORY_ENTRIES, afterDeliveryAnomalies: 0, sla: 'MET', notifications: DELIVERED_ONLY },
  duplicate: { status: 'DELIVERED', historyEntries: NORMAL_HISTORY_ENTRIES, afterDeliveryAnomalies: 0, sla: 'MET', notifications: DELIVERED_ONLY },
  'out-of-order': { status: 'DELIVERED', historyEntries: NORMAL_HISTORY_ENTRIES, afterDeliveryAnomalies: 0, sla: 'MET', notifications: DELIVERED_ONLY },
  late: { status: 'DELIVERED', historyEntries: NORMAL_HISTORY_ENTRIES + 1, afterDeliveryAnomalies: 0, sla: 'MET', notifications: DELIVERED_ONLY },
  many: { status: 'DELIVERED', historyEntries: NORMAL_HISTORY_ENTRIES, afterDeliveryAnomalies: 0, sla: 'MET', notifications: DELIVERED_ONLY },
  // AC-08: registered only.
  'sla-breach': {
    status: 'REGISTERED',
    historyEntries: 1,
    afterDeliveryAnomalies: 0,
    sla: 'BREACHED',
    slaReason: 'NOT_DELIVERED_IN_TIME',
    notifications: ['SLA_BREACHED'],
  },
  // Registration + the late-reported on-time delivery. The breach notification stays (no correction, ADR-0019).
  'sla-resolved': {
    status: 'DELIVERED',
    historyEntries: 2,
    afterDeliveryAnomalies: 0,
    sla: 'RESOLVED',
    notifications: ['SLA_BREACHED', 'DELIVERED'],
  },
}

function plannedShipment(name: ScenarioName, index: number, options: PlanOptions): PlannedShipment {
  const key = `${name}-${index}`
  const sla = name === 'sla-breach' || name === 'sla-resolved'
  return {
    key,
    registration: {
      orderReference: `SIM-${options.runId}-${key}`,
      originFacilityId: SCAN_PLACES.ACCEPTED.facilityId,
      destination: 'Brno',
      recipientId: `cust-sim-${options.runId}-${index}`,
      expectedDeliveryAt: sla ? dueNow(options.now) : expectedDeliveryAt(options.now),
    },
    expected: EXPECTATIONS[name],
  }
}

function physicalScans(shipmentKey: string, uuid: () => string): Record<ScanType, PlannedScan> {
  const scan = (type: ScanType): PlannedScan => ({
    eventId: uuid(),
    shipmentKey,
    type,
    relativeTo: 'anchor',
    offsetSeconds: SCAN_OFFSET_SECONDS[type],
    ...SCAN_PLACES[type],
  })
  return {
    ACCEPTED: scan('ACCEPTED'),
    ARRIVED_AT_HUB: scan('ARRIVED_AT_HUB'),
    OUT_FOR_DELIVERY: scan('OUT_FOR_DELIVERY'),
    DELIVERED: scan('DELIVERED'),
  }
}

const send = (scan: PlannedScan, resend = false): Step => ({ kind: 'scan', scan, resend })

/** Steps of one shipment in the scenarios that handle shipments one after another. */
function singleShipmentSteps(
  name: Exclude<ScenarioName, 'many' | 'sla-breach' | 'sla-resolved'>,
  shipment: PlannedShipment,
  options: PlanOptions,
  uuid: () => string,
): Step[] {
  const scans = physicalScans(shipment.key, uuid)
  const register: Step = { kind: 'register', shipmentKey: shipment.key }
  const inOrder = SCAN_TYPES.map((type) => send(scans[type]))

  switch (name) {
    case 'normal':
      return [register, ...inOrder]
    case 'duplicate':
      // AC-02: the hub scan is sent twice, the same object, so the same eventId and content.
      return [
        register,
        send(scans.ACCEPTED),
        send(scans.ARRIVED_AT_HUB),
        send(scans.ARRIVED_AT_HUB, true),
        send(scans.OUT_FOR_DELIVERY),
        send(scans.DELIVERED),
      ]
    case 'out-of-order':
      // AC-03: the same scans, later ones first; their occurredAt stays chronological.
      return [register, ...[...SCAN_TYPES].reverse().map((type) => send(scans[type]))]
    case 'late': {
      // R6: a scan that happened before the delivery but reaches the system after it.
      const late: PlannedScan = {
        eventId: uuid(),
        shipmentKey: shipment.key,
        type: 'ARRIVED_AT_HUB',
        relativeTo: 'anchor',
        offsetSeconds: LATE_SCAN_OFFSET_SECONDS,
        ...LATE_SCAN_PLACE,
      }
      return [
        register,
        ...inOrder,
        { kind: 'pause', ms: options.lateDelayMs, reason: 'late scan arrives after the delivery' },
        send(late),
      ]
    }
  }
}

/**
 * sla-breach (AC-08): registered, never delivered; the deadline passes during the run.
 * sla-resolved: wait for the incident, then a delivery that happened before the deadline arrives
 * late. All registrations come first, right after planning, so "due now" is about their
 * registration time.
 */
function slaSteps(name: 'sla-breach' | 'sla-resolved', shipments: PlannedShipment[], uuid: () => string): Step[] {
  const registrations: Step[] = shipments.map((shipment) => ({ kind: 'register', shipmentKey: shipment.key }))
  if (name === 'sla-breach') return registrations
  return [
    ...registrations,
    ...shipments.flatMap((shipment): Step[] => [
      { kind: 'wait-sla', shipmentKey: shipment.key, status: 'BREACHED' },
      send({
        eventId: uuid(),
        shipmentKey: shipment.key,
        type: 'DELIVERED',
        relativeTo: 'effectiveDeadline',
        offsetSeconds: SLA_RESOLVED_DELIVERY_OFFSET_SECONDS,
        ...SCAN_PLACES.DELIVERED,
      }),
    ]),
  ]
}

export function planScenario(name: ScenarioName, options: PlanOptions): ScenarioPlan {
  const uuid = options.randomUUID ?? nodeRandomUUID
  const count = Math.max(1, Math.floor(options.shipments))
  const shipments = Array.from({ length: count }, (_, i) => plannedShipment(name, i + 1, options))

  if (name === 'sla-breach' || name === 'sla-resolved') {
    return { name, shipments, steps: slaSteps(name, shipments, uuid) }
  }

  if (name === 'many') {
    // All registrations first, then the scans round-robin: the first scan of every shipment,
    // then the second of every shipment, and so on.
    const scansByShipment = shipments.map((shipment) => physicalScans(shipment.key, uuid))
    const steps: Step[] = shipments.map((shipment) => ({
      kind: 'register',
      shipmentKey: shipment.key,
    }))
    for (const type of SCAN_TYPES) {
      for (const scans of scansByShipment) steps.push(send(scans[type]))
    }
    return { name, shipments, steps }
  }

  return {
    name,
    shipments,
    steps: shipments.flatMap((shipment) => singleShipmentSteps(name, shipment, options, uuid)),
  }
}
