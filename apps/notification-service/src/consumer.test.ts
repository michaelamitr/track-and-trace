import { DatabaseUnavailableError } from '@tt/db'
import { describe, expect, it } from 'vitest'
import { isTransient } from './consumer.js'
import { QuarantineConflictError } from './db/quarantine.js'

describe('isTransient (ADR-0015 rule 1)', () => {
  it('is true for an unavailable database, which includes both time limits', () => {
    expect(isTransient(new DatabaseUnavailableError({ cause: new Error('Query read timeout') }))).toBe(true)
  })

  it.each([
    ['an event Notification does not consume', new Error('Unexpected parcel.accepted on logistics.parcel.delivered.v1')],
    ['a quarantine conflict', new QuarantineConflictError('already quarantined')],
    ['a database error that waiting does not fix', Object.assign(new Error('permission denied'), { code: '42501' })],
  ])('is false for %s', (_name, err) => {
    expect(isTransient(err)).toBe(false)
  })
})
