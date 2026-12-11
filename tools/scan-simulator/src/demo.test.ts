import { afterEach, describe, expect, it } from 'vitest'
import { checkShipment, runDemo, type DemoOptions } from './demo.js'
import { fakeClock, startStub, type Stub, type StubOptions } from './test-stub.js'

let stub: Stub | undefined
afterEach(async () => {
  await stub?.close()
  stub = undefined
})

async function demo(stubOptions: Partial<StubOptions> = {}, overrides: Partial<DemoOptions> = {}) {
  const clock = fakeClock()
  stub = await startStub({ now: clock.now, ...stubOptions })
  const lines: string[] = []
  const code = await runDemo({
    urls: { shipment: stub.url, scanIngestion: stub.url, tracking: stub.url, sla: stub.url, notification: stub.url },
    clock,
    out: (line) => lines.push(line),
    retry: { maxAttempts: 3, baseDelayMs: 100 },
    delayMs: 0,
    lateDelayMs: 2000,
    manyShipments: 3,
    readyTimeoutMs: 5_000,
    // Virtual time; longer than the stub's grace period (10 s), so sla-resolved can wait for BREACHED.
    trackingTimeoutMs: 30_000,
    pollIntervalMs: 500,
    runId: 'test',
    ...overrides,
  })
  return { code, lines, text: lines.join('\n'), stub }
}

const count = (text: string, needle: string) => text.split(needle).length - 1

describe('runDemo', () => {
  it('waits for readiness and for Tracking, SLA and Notification, then reports ✓ for every shipment and exits 0', async () => {
    const { code, text, stub } = await demo({ notReadyTimes: 2, trackingLag: 3 })
    expect(code).toBe(0)
    // Readiness was polled until it answered 200, for all five services.
    expect(stub.requests.filter((r) => r.path === '/health/ready').length).toBe(2 + 5)
    expect(text).toContain('✓ SLA Monitoring ready')
    expect(text).toContain('✓ Notification ready')
    // Tracking answered 404 first and was polled again, not read once after a fixed sleep.
    const firstShipment = stub.requests.find((r) => r.path.startsWith('/tracking/'))!.path
    expect(stub.requests.filter((r) => r.path === firstShipment).length).toBeGreaterThan(3)
    // 9 shipments (normal, duplicate, out-of-order, late, 3 × many, sla-breach, sla-resolved).
    expect(count(text, '✓ status DELIVERED')).toBe(8)
    expect(count(text, '✓ status REGISTERED')).toBe(1)
    expect(count(text, '✓ history entries 5')).toBe(6)
    expect(count(text, '✓ history entries 6')).toBe(1)
    expect(count(text, '✓ history entries 2')).toBe(1)
    expect(count(text, '✓ history entries 1')).toBe(1)
    expect(count(text, '✓ after-delivery anomalies 0')).toBe(9)
    // AC-09 for every delivered scenario, AC-08 and the resolved incident.
    expect(count(text, '✓ SLA MET')).toBe(7)
    expect(count(text, '✓ SLA BREACHED')).toBe(1)
    expect(count(text, '✓ SLA reason NOT_DELIVERED_IN_TIME')).toBe(1)
    expect(count(text, '✓ SLA RESOLVED')).toBe(1)
    // AC-02 and AC-08: one notification of each expected type, sent; the resolved breach keeps its notification.
    expect(count(text, '✓ notifications DELIVERED, each SENT once (got DELIVERED SENT)')).toBe(7)
    expect(count(text, '✓ notifications SLA_BREACHED, each SENT once (got SLA_BREACHED SENT)')).toBe(1)
    expect(count(text, '✓ notifications SLA_BREACHED + DELIVERED, each SENT once (got SLA_BREACHED SENT, DELIVERED SENT)')).toBe(1)
    expect(text).not.toContain('✗')
    expect(text).toContain('✓ all 9 shipments as expected')
    // sla-resolved waited for BREACHED, then sent its delivery 5 s before the effective deadline.
    const resolved = stub.scanRequests().at(-1)
    const slaRead = stub.requests.filter((r) => r.path === `/sla/${resolved.shipmentId}`)
    expect(slaRead.length).toBeGreaterThan(1)
    expect(text).toMatch(/sla-resolved .* SLA BREACHED, effective deadline (\S+)/)
    const deadline = /SLA BREACHED, effective deadline (\S+)/.exec(text)![1]!
    expect(Date.parse(deadline) - Date.parse(resolved.occurredAt)).toBe(5_000)
    // The history is printed: time, status, facility.
    expect(text).toMatch(/\d{4}-\d\d-\d\dT[\d:.]+Z {2}REGISTERED {8}-/)
    expect(text).toContain('anomalies: after delivery 0, conflicts 0')
  })

  it('a shipment that never reaches its expected state: ✗ after the timeout, exit code 1', async () => {
    const { code, text } = await demo({ ignoreScanTypes: ['DELIVERED'] })
    expect(code).toBe(1)
    expect(text).toContain('✗ status DELIVERED (got OUT_FOR_DELIVERY)')
    expect(text).toContain('✗ history entries 5 (got 4)')
    // Without the delivery the stub reports the deadline as missed: all 8 delivered shipments fail.
    expect(text).toContain('✗ timeout: 8 shipment(s)')
  })

  it('a server clock far ahead puts REGISTERED after the delivery: the anomaly check fails', async () => {
    const { code, text } = await demo({ serverClockAheadMs: 60_000 })
    expect(code).toBe(1)
    expect(count(text, '✓ status DELIVERED')).toBe(8)
    // Every shipment with a delivery; sla-breach has none.
    expect(count(text, '✗ after-delivery anomalies 0 (got 1)')).toBe(8)
    expect(text).not.toContain('✗ timeout')
  })

  it('a missing or extra notification fails the check, and the demo waits for it until the timeout', async () => {
    const { code, text, stub } = await demo({ ignoreScanTypes: ['DELIVERED'] })
    expect(code).toBe(1)
    expect(count(text, '✗ notifications DELIVERED, each SENT once (got none)')).toBe(7)
    expect(text).toContain('✗ notifications SLA_BREACHED + DELIVERED, each SENT once (got SLA_BREACHED SENT)')
    // Polled again and again, not read once.
    const first = stub.requests.find((r) => r.path.startsWith('/notifications/'))!.path
    expect(stub.requests.filter((r) => r.path === first).length).toBeGreaterThan(3)
  })

  it('a scan that is not accepted makes the demo fail', async () => {
    const { code, text } = await demo({ scanResponses: [400] })
    expect(code).toBe(1)
    expect(text).toContain('✗ 1 registration(s) or scan(s) were not accepted')
  })

  it('a service that never becomes ready: ✗ and exit code 1, nothing is sent', async () => {
    const { code, text, stub } = await demo({ notReadyTimes: 1_000 }, { readyTimeoutMs: 2_000 })
    expect(code).toBe(1)
    expect(text).toContain('✗ Shipment not ready after 2000 ms')
    expect(stub.requests.some((r) => r.method === 'POST')).toBe(false)
  })

  it('SLA expectations fail: an incident that never comes, and a delivered shipment that is not MET', async () => {
    const { code, text } = await demo({ slaGraceMs: 3_600_000 })
    expect(code).toBe(1)
    // sla-resolved never sees BREACHED within the limit, so its delivery is not sent.
    expect(text).toMatch(/sla-resolved .* SLA not BREACHED in time \(got PENDING\)  FAILED/)
    expect(text).toContain('skipped: effective deadline unknown')
    expect(text).toContain('✗ SLA BREACHED (got PENDING)')
    expect(text).toContain('✗ SLA RESOLVED (got PENDING)')
    expect(count(text, '✓ SLA MET')).toBe(7)
  })
})

describe('checkShipment: notifications', () => {
  const shipment = {
    scenario: 'sla-resolved',
    key: 'sla-resolved-1',
    shipmentId: 'x',
    trackingNumber: 'PF-1',
    registeredAt: 0,
    anchor: 0,
    expected: {
      status: 'DELIVERED' as const,
      historyEntries: 2,
      afterDeliveryAnomalies: 0,
      sla: 'RESOLVED' as const,
      notifications: ['SLA_BREACHED', 'DELIVERED'] as const,
    },
  }
  const notificationCheck = (notifications: { type: string; status: string }[] | undefined) =>
    checkShipment(shipment, { trackingStatus: 200, history: [], notifications }).at(-1)!

  it('passes with exactly one SENT notification of each expected type, in any order', () => {
    expect(notificationCheck([{ type: 'DELIVERED', status: 'SENT' }, { type: 'SLA_BREACHED', status: 'SENT' }]).ok).toBe(true)
  })

  it.each([
    ['one is missing', [{ type: 'SLA_BREACHED', status: 'SENT' }]],
    ['one is still pending', [{ type: 'SLA_BREACHED', status: 'SENT' }, { type: 'DELIVERED', status: 'PENDING_RECIPIENT' }]],
    ['one type twice', [{ type: 'SLA_BREACHED', status: 'SENT' }, { type: 'SLA_BREACHED', status: 'SENT' }]],
    [
      'an extra one',
      [
        { type: 'SLA_BREACHED', status: 'SENT' },
        { type: 'DELIVERED', status: 'SENT' },
        { type: 'DELIVERED', status: 'SENT' },
      ],
    ],
    ['no answer', undefined],
  ])('fails when %s', (_name, notifications) => {
    expect(notificationCheck(notifications).ok).toBe(false)
  })
})
