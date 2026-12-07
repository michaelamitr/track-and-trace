// Scenario planning: what is sent and in which order. Pure, no HTTP and no clock reads, so the
// tests can check the plans directly. Scan times are offsets from the shipment's anchor, which is
// only known after the registration (see run.ts).

import { randomUUID as nodeRandomUUID } from 'node:crypto'

export const SCAN_TYPES = ['ACCEPTED', 'ARRIVED_AT_HUB', 'OUT_FOR_DELIVERY', 'DELIVERED'] as const
export type ScanType = (typeof SCAN_TYPES)[number]

export const SCENARIO_NAMES = ['normal', 'duplicate', 'out-of-order', 'late', 'many'] as const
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

/** What Tracking must show for the shipment once all its events are processed. */
export type Expectation = {
  status: 'DELIVERED'
  historyEntries: number
  afterDeliveryAnomalies: number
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
  /** Whole seconds after the shipment's anchor; always > 0. */
  readonly offsetSeconds: number
  readonly facilityId: string
  readonly scannerId: string
}

export type Step =
  | { kind: 'register'; shipmentKey: string }
  | { kind: 'scan'; scan: PlannedScan; resend: boolean }
  | { kind: 'pause'; ms: number; reason: string }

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

function plannedShipment(
  name: ScenarioName,
  index: number,
  options: PlanOptions,
  historyEntries: number,
): PlannedShipment {
  const key = `${name}-${index}`
  return {
    key,
    registration: {
      orderReference: `SIM-${options.runId}-${key}`,
      originFacilityId: SCAN_PLACES.ACCEPTED.facilityId,
      destination: 'Brno',
      recipientId: `cust-sim-${options.runId}-${index}`,
      expectedDeliveryAt: expectedDeliveryAt(options.now),
    },
    expected: { status: 'DELIVERED', historyEntries, afterDeliveryAnomalies: 0 },
  }
}

function physicalScans(shipmentKey: string, uuid: () => string): Record<ScanType, PlannedScan> {
  const scan = (type: ScanType): PlannedScan => ({
    eventId: uuid(),
    shipmentKey,
    type,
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
  name: Exclude<ScenarioName, 'many'>,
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

export function planScenario(name: ScenarioName, options: PlanOptions): ScenarioPlan {
  const uuid = options.randomUUID ?? nodeRandomUUID
  const count = Math.max(1, Math.floor(options.shipments))
  const historyEntries = name === 'late' ? NORMAL_HISTORY_ENTRIES + 1 : NORMAL_HISTORY_ENTRIES
  const shipments = Array.from({ length: count }, (_, i) =>
    plannedShipment(name, i + 1, options, historyEntries),
  )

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
