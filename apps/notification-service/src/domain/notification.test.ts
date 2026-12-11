import { describe, expect, it } from 'vitest'
import { breached, delivered, registered } from '../test-events.js'
import { isNotificationEvent, messageOf, notificationRequestOf } from './notification.js'

describe('notification types (ADR-0019)', () => {
  it('parcel.delivered asks for DELIVERED with the event as its source', () => {
    const event = delivered()
    expect(notificationRequestOf(event)).toEqual({ type: 'DELIVERED', sourceEventId: event.eventId, effectiveDeadline: null })
  })

  it('sla.breached asks for SLA_BREACHED and keeps the effective deadline', () => {
    const event = breached({ effectiveDeadline: '2026-10-29T16:15:00.000Z' })
    expect(notificationRequestOf(event)).toEqual({
      type: 'SLA_BREACHED',
      sourceEventId: event.eventId,
      effectiveDeadline: new Date('2026-10-29T16:15:00.000Z'),
    })
  })

  it('consumes registrations, deliveries and breaches only', () => {
    expect(isNotificationEvent(registered())).toBe(true)
    expect(isNotificationEvent(delivered())).toBe(true)
    expect(isNotificationEvent(breached())).toBe(true)
    expect(isNotificationEvent({ ...delivered(), eventType: 'parcel.accepted' } as never)).toBe(false)
  })
})

describe('messageOf', () => {
  it('writes one English sentence per type', () => {
    expect(messageOf('DELIVERED', 'PF-1234567890', null)).toBe('Parcel PF-1234567890 was delivered.')
    expect(messageOf('SLA_BREACHED', 'PF-1234567890', new Date('2026-10-29T16:15:00Z'))).toBe(
      'Parcel PF-1234567890 missed its delivery deadline of 2026-10-29T16:15:00.000Z.',
    )
  })

  it('refuses an SLA_BREACHED message without a deadline', () => {
    expect(() => messageOf('SLA_BREACHED', 'PF-1', null)).toThrow('needs the effective deadline')
  })
})
