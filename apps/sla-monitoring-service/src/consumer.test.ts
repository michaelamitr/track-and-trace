import { DatabaseUnavailableError } from '@tt/db'
import { describe, expect, it, vi } from 'vitest'
import { CatchUpGate } from './catch-up.js'
import { isTransient, slaConsumeOptions } from './consumer.js'
import { QuarantineConflictError } from './db/quarantine.js'
import { parcel, registered } from './test-events.js'

describe('isTransient (ADR-0015 rule 1)', () => {
  it('is true for an unavailable database, which includes both time limits', () => {
    expect(isTransient(new DatabaseUnavailableError({ cause: new Error('Query read timeout') }))).toBe(true)
  })

  it.each([
    ['an event SLA does not consume', new Error('Unexpected parcel.accepted on logistics.parcel.delivered.v1')],
    ['a quarantine conflict', new QuarantineConflictError('already quarantined')],
    ['a database error that waiting does not fix', Object.assign(new Error('permission denied'), { code: '42501' })],
  ])('is false for %s', (_name, err) => {
    expect(isTransient(err)).toBe(false)
  })
})

describe('slaConsumeOptions', () => {
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  const metadata = (pending: number) => ({ streamSequence: 1, subject: 's', deliveryCount: 1, pending })

  function options(gate: CatchUpGate) {
    // No database: the handler fails after the gate was updated.
    const pool = { connect: () => Promise.reject(new Error('no database in a unit test')) }
    return slaConsumeOptions({ pool: pool as never, log, gate, gracePeriodMs: 0, clock: { now: () => new Date() } })
  }

  it('onIdle opens the gate; a delivery with pending messages closes it before processing', async () => {
    const gate = new CatchUpGate()
    const opts = options(gate)

    await opts.onIdle?.()
    expect(gate.caughtUp).toBe(true)

    await expect(opts.handler(registered('2026-10-28T08:00:00Z'), metadata(4))).rejects.toThrow('no database')
    expect(gate.caughtUp).toBe(false)
  })

  it('a delivery with nothing pending leaves the gate open', async () => {
    const gate = new CatchUpGate()
    const opts = options(gate)
    await opts.onIdle?.()

    await expect(opts.handler(registered('2026-10-28T08:00:00Z'), metadata(0))).rejects.toThrow('no database')
    expect(gate.caughtUp).toBe(true)
  })

  it('an event outside the filter is a permanent error', async () => {
    const opts = options(new CatchUpGate())
    const accepted = { ...parcel('parcel.delivered', '2026-10-28T09:00:00Z'), eventType: 'parcel.accepted' as const }

    await expect(opts.handler(accepted, metadata(0))).rejects.toThrow('Unexpected parcel.accepted')
  })
})
