import { describe, expect, it } from 'vitest'
import {
  planScenario,
  SCAN_TYPES,
  SCENARIO_NAMES,
  type PlannedScan,
  type ScenarioName,
  type ScenarioPlan,
} from './scenarios.js'

const now = new Date('2026-12-07T10:00:00Z')
const plan = (name: ScenarioName, shipments = 1): ScenarioPlan =>
  planScenario(name, { runId: 'run1', shipments, lateDelayMs: 2000, now })

const sentScans = (p: ScenarioPlan): { scan: PlannedScan; resend: boolean }[] =>
  p.steps.flatMap((step) => (step.kind === 'scan' ? [{ scan: step.scan, resend: step.resend }] : []))

const lifecycleIndex = (scan: PlannedScan) => SCAN_TYPES.indexOf(scan.type)

describe('planScenario', () => {
  it('normal: registers, then the four scans in lifecycle and time order', () => {
    const p = plan('normal')
    expect(p.steps[0]).toEqual({ kind: 'register', shipmentKey: 'normal-1' })
    const scans = sentScans(p).map((s) => s.scan)
    expect(scans.map((s) => s.type)).toEqual([...SCAN_TYPES])
    const offsets = scans.map((s) => s.offsetSeconds)
    expect(offsets).toEqual([...offsets].sort((a, b) => a - b))
    expect(new Set(offsets).size).toBe(offsets.length)
    expect(p.shipments[0]!.expected).toEqual({
      status: 'DELIVERED',
      historyEntries: 5,
      afterDeliveryAnomalies: 0,
      sla: 'MET',
      notifications: ['DELIVERED'],
    })
  })

  it('every scan timed from the anchor happens after it (offset > 0), so the registration stays first', () => {
    for (const name of SCENARIO_NAMES) {
      for (const { scan } of sentScans(plan(name, 3))) {
        if (scan.relativeTo === 'anchor') expect(scan.offsetSeconds).toBeGreaterThan(0)
      }
    }
  })

  it('sla-breach: registration only, due now in whole seconds, expects BREACHED NOT_DELIVERED_IN_TIME and one notification (AC-08)', () => {
    const p = planScenario('sla-breach', { runId: 'run1', shipments: 1, lateDelayMs: 0, now: new Date('2026-12-07T10:00:00.750Z') })
    expect(p.steps).toEqual([{ kind: 'register', shipmentKey: 'sla-breach-1' }])
    expect(p.shipments[0]!.registration.expectedDeliveryAt).toBe('2026-12-07T10:00:00Z')
    expect(p.shipments[0]!.expected).toEqual({
      status: 'REGISTERED',
      historyEntries: 1,
      afterDeliveryAnomalies: 0,
      sla: 'BREACHED',
      slaReason: 'NOT_DELIVERED_IN_TIME',
      notifications: ['SLA_BREACHED'],
    })
  })

  it('sla-resolved: registration, wait for BREACHED, then DELIVERED 5 s before the effective deadline', () => {
    const p = plan('sla-resolved')
    expect(p.steps.map((step) => step.kind)).toEqual(['register', 'wait-sla', 'scan'])
    expect(p.steps[1]).toEqual({ kind: 'wait-sla', shipmentKey: 'sla-resolved-1', status: 'BREACHED' })
    const [delivery] = sentScans(p)
    expect(delivery!.scan).toMatchObject({ type: 'DELIVERED', relativeTo: 'effectiveDeadline', offsetSeconds: -5 })
    expect(p.shipments[0]!.registration.expectedDeliveryAt).toBe('2026-12-07T10:00:00Z')
    expect(p.shipments[0]!.expected).toEqual({
      status: 'DELIVERED',
      historyEntries: 2,
      afterDeliveryAnomalies: 0,
      sla: 'RESOLVED',
      notifications: ['SLA_BREACHED', 'DELIVERED'],
    })
  })

  it('every physical scan has its own eventId', () => {
    for (const name of SCENARIO_NAMES) {
      const firstSends = sentScans(plan(name, 3)).filter((s) => !s.resend)
      const ids = firstSends.map((s) => s.scan.eventId)
      expect(new Set(ids).size).toBe(ids.length)
    }
  })

  it('duplicate: one scan is sent twice with the same eventId and content (AC-02)', () => {
    const sends = sentScans(plan('duplicate'))
    expect(sends).toHaveLength(5)
    const resends = sends.filter((s) => s.resend)
    expect(resends).toHaveLength(1)
    const original = sends.find((s) => !s.resend && s.scan.eventId === resends[0]!.scan.eventId)
    expect(original).toBeDefined()
    expect(resends[0]!.scan).toEqual(original!.scan)
    expect(new Set(sends.map((s) => s.scan.eventId)).size).toBe(4)
    expect(plan('duplicate').shipments[0]!.expected.historyEntries).toBe(5)
  })

  it('out-of-order: the same scans, sent in an order different from occurredAt (AC-03)', () => {
    const scans = sentScans(plan('out-of-order')).map((s) => s.scan)
    expect([...scans.map((s) => s.type)].sort()).toEqual([...SCAN_TYPES].sort())
    const sentOffsets = scans.map((s) => s.offsetSeconds)
    expect(sentOffsets).not.toEqual([...sentOffsets].sort((a, b) => a - b))
    // occurredAt stays chronological in lifecycle order.
    const byLifecycle = [...scans].sort((a, b) => lifecycleIndex(a) - lifecycleIndex(b))
    const lifecycleOffsets = byLifecycle.map((s) => s.offsetSeconds)
    expect(lifecycleOffsets).toEqual([...lifecycleOffsets].sort((a, b) => a - b))
    expect(new Set(lifecycleOffsets).size).toBe(4)
    expect(plan('out-of-order').shipments[0]!.expected.historyEntries).toBe(5)
  })

  it('late: after DELIVERED and a pause, a new scan whose occurredAt is before the delivery', () => {
    const p = plan('late')
    const deliveredAt = p.steps.findIndex((s) => s.kind === 'scan' && s.scan.type === 'DELIVERED')
    const after = p.steps.slice(deliveredAt + 1)
    expect(after[0]).toMatchObject({ kind: 'pause', ms: 2000 })
    expect(after).toHaveLength(2)
    const late = after[1]!
    const delivered = p.steps[deliveredAt]!
    if (late.kind !== 'scan' || delivered.kind !== 'scan') throw new Error('expected scans')
    expect(late.resend).toBe(false)
    expect(late.scan.offsetSeconds).toBeLessThan(delivered.scan.offsetSeconds)
    expect(late.scan.offsetSeconds).toBeGreaterThan(0)
    expect(p.shipments[0]!.expected).toEqual({
      status: 'DELIVERED',
      historyEntries: 6,
      afterDeliveryAnomalies: 0,
      sla: 'MET',
      notifications: ['DELIVERED'],
    })
  })

  it('many: all registrations first, then the scans interleaved across shipments', () => {
    const p = plan('many', 3)
    expect(p.shipments.map((s) => s.key)).toEqual(['many-1', 'many-2', 'many-3'])
    expect(p.steps.slice(0, 3).every((s) => s.kind === 'register')).toBe(true)
    const scans = sentScans(p).map((s) => s.scan)
    expect(scans).toHaveLength(12)
    // Consecutive scans always belong to different shipments.
    for (let i = 1; i < scans.length; i++) {
      expect(scans[i]!.shipmentKey).not.toBe(scans[i - 1]!.shipmentKey)
    }
    // Each shipment still gets its scans in lifecycle order.
    for (const shipment of p.shipments) {
      const own = scans.filter((s) => s.shipmentKey === shipment.key).map((s) => s.type)
      expect(own).toEqual([...SCAN_TYPES])
    }
  })

  it('registration: unique orderReference per run and shipment, delivery expected days ahead', () => {
    const a = plan('many', 3)
    const b = planScenario('many', { runId: 'run2', shipments: 3, lateDelayMs: 0, now })
    const refs = [...a.shipments, ...b.shipments].map((s) => s.registration.orderReference)
    expect(new Set(refs).size).toBe(6)
    for (const ref of refs) expect(ref.length).toBeLessThanOrEqual(64)
    const expected = Date.parse(a.shipments[0]!.registration.expectedDeliveryAt)
    expect(expected - now.getTime()).toBeGreaterThanOrEqual(2 * 24 * 3600_000)
    expect(expected - now.getTime()).toBeLessThanOrEqual(5 * 24 * 3600_000)
    expect(a.shipments[0]!.registration.expectedDeliveryAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/)
  })
})
