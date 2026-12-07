import { afterEach, describe, expect, it } from 'vitest'
import { runScenario, ANCHOR_MARGIN_MS, SEND_MARGIN_MS, type RunOptions } from './run.js'
import { planScenario, SCENARIO_NAMES, type ScenarioName } from './scenarios.js'
import { fakeClock, startStub, type Stub } from './test-stub.js'

let stub: Stub | undefined
afterEach(async () => {
  await stub?.close()
  stub = undefined
})

async function setup(stubOptions: Partial<Parameters<typeof startStub>[0]> = {}) {
  const clock = fakeClock()
  stub = await startStub({ now: clock.now, ...stubOptions })
  const lines: string[] = []
  const options: RunOptions = {
    urls: { shipment: stub.url, scanIngestion: stub.url, tracking: stub.url },
    delayMs: 100,
    retry: { maxAttempts: 4, baseDelayMs: 100 },
    clock,
    out: (line) => lines.push(line),
  }
  return { clock, stub, lines, options }
}

const plan = (name: ScenarioName, shipments = 1) =>
  planScenario(name, { runId: 'test', shipments, lateDelayMs: 2000, now: new Date('2026-12-07T10:00:00Z') })

describe('runScenario timeline', () => {
  it.each(SCENARIO_NAMES)('%s: every occurredAt is after the anchor and in the past when sent', async (name) => {
    const { options } = await setup()
    const result = await runScenario(plan(name, 3), options)
    expect(result.failures).toBe(0)
    for (const scan of result.scans) {
      const shipment = result.shipments.find((s) => s.shipmentId === scan.shipmentId)!
      const occurredAt = Date.parse(scan.occurredAt)
      expect(shipment.anchor).toBeGreaterThanOrEqual(shipment.registeredAt + ANCHOR_MARGIN_MS)
      expect(occurredAt).toBeGreaterThan(shipment.anchor)
      // Never in the future, and at least the margin in the past.
      expect(occurredAt).toBeLessThanOrEqual(scan.sentAt - SEND_MARGIN_MS)
      expect(scan.occurredAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/)
    }
  })

  it('waits only seconds: a single shipment takes under 15 s of (virtual) time', async () => {
    const { clock, options } = await setup()
    const start = clock.now()
    await runScenario(plan('out-of-order'), options)
    expect(clock.now() - start).toBeLessThan(15_000)
  })

  it('out-of-order: the stub receives the scans with occurredAt not ascending', async () => {
    const { stub, options } = await setup()
    await runScenario(plan('out-of-order'), options)
    const times = stub.scanRequests().map((b) => Date.parse(b.occurredAt))
    expect(times).not.toEqual([...times].sort((a, b) => a - b))
  })

  it('duplicate: the second copy is byte-for-byte the same request', async () => {
    const { stub, options } = await setup()
    await runScenario(plan('duplicate'), options)
    const bodies = stub.scanRequests()
    expect(bodies).toHaveLength(5)
    const counts = new Map<string, number>()
    for (const b of bodies) counts.set(b.eventId, (counts.get(b.eventId) ?? 0) + 1)
    const [duplicateId] = [...counts].find(([, n]) => n === 2)!
    const copies = bodies.filter((b) => b.eventId === duplicateId)
    expect(copies[1]).toEqual(copies[0])
  })
})

describe('runScenario retries (AC-07)', () => {
  it('503 then 202: the scan is resent with the same eventId and content', async () => {
    const { stub, clock, lines, options } = await setup({ scanResponses: [503, 202] })
    const result = await runScenario(plan('normal'), options)
    const bodies = stub.scanRequests()
    expect(bodies).toHaveLength(5)
    expect(bodies[1]).toEqual(bodies[0])
    expect(result.failures).toBe(0)
    expect(result.scans[0]).toMatchObject({ attempts: 2, status: 202 })
    expect(clock.sleeps).toContain(100)
    expect(lines.some((line) => line.includes('503 → resend in 100 ms (attempt 2/4)'))).toBe(true)
  })

  it('500 then 202: the scan is resent with the same eventId and content', async () => {
    const { stub, lines, options } = await setup({ scanResponses: [500, 202] })
    const result = await runScenario(plan('normal'), options)
    const bodies = stub.scanRequests()
    expect(bodies).toHaveLength(5)
    expect(bodies[1]).toEqual(bodies[0])
    expect(result.failures).toBe(0)
    expect(result.scans[0]).toMatchObject({ attempts: 2, status: 202 })
    expect(lines.some((line) => line.includes('500 → resend in 100 ms (attempt 2/4)'))).toBe(true)
  })

  it('a network error is retried with the same eventId, with growing pauses', async () => {
    const { stub, clock, options } = await setup({ scanResponses: ['drop', 503, 202] })
    const result = await runScenario(plan('normal'), options)
    const bodies = stub.scanRequests()
    expect(bodies.slice(0, 3).map((b) => b.eventId)).toEqual(Array(3).fill(bodies[0].eventId))
    expect(bodies.slice(1, 3)).toEqual([bodies[0], bodies[0]])
    expect(result.scans[0]).toMatchObject({ attempts: 3, status: 202 })
    const pauses = clock.sleeps.filter((ms) => ms === 100 || ms === 200)
    expect(pauses).toEqual(expect.arrayContaining([100, 200]))
  })

  it('gives up after maxAttempts and counts the failure', async () => {
    const { stub, options } = await setup({ scanResponses: [503, 503, 503, 503] })
    const result = await runScenario(plan('normal'), options)
    const first = stub.scanRequests().filter((b) => b.type === 'ACCEPTED')
    expect(first).toHaveLength(4)
    expect(result.failures).toBe(1)
    expect(result.scans[0]).toMatchObject({ attempts: 4, status: 503 })
  })

  it('a 400 is not retried', async () => {
    const { stub, options } = await setup({ scanResponses: [400] })
    const result = await runScenario(plan('normal'), options)
    expect(stub.scanRequests().filter((b) => b.type === 'ACCEPTED')).toHaveLength(1)
    expect(result.failures).toBe(1)
  })
})
