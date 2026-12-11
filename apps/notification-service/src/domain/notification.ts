import type { LogisticsEvent } from '@tt/contracts'

// Notification rules (ADR-0019). Pure: no database, no clock.

export const NOTIFICATION_TYPES = ['DELIVERED', 'SLA_BREACHED'] as const
export type NotificationType = (typeof NOTIFICATION_TYPES)[number]

export const NOTIFICATION_STATUSES = ['PENDING_RECIPIENT', 'SENT'] as const
export type NotificationStatus = (typeof NOTIFICATION_STATUSES)[number]

/** The events of the consumer "notification". */
export type NotificationEvent = Extract<
  LogisticsEvent,
  { eventType: 'shipment.registered' | 'parcel.delivered' | 'sla.breached' }
>

/** The events that lead to a notification. */
export type NotifyingEvent = Extract<NotificationEvent, { eventType: 'parcel.delivered' | 'sla.breached' }>

export function isNotificationEvent(event: LogisticsEvent): event is NotificationEvent {
  return (
    event.eventType === 'shipment.registered' ||
    event.eventType === 'parcel.delivered' ||
    event.eventType === 'sla.breached'
  )
}

/** From shipment.registered (ADR-0002); known once the registration is processed. */
export type Recipient = { recipientId: string; trackingNumber: string }

/** What a notifying event asks for; the message is written only once the recipient is known. */
export type NotificationRequest = {
  type: NotificationType
  sourceEventId: string
  /** SLA_BREACHED only: the effectiveDeadline of the sla.breached. */
  effectiveDeadline: Date | null
}

export function notificationRequestOf(event: NotifyingEvent): NotificationRequest {
  if (event.eventType === 'parcel.delivered') {
    return { type: 'DELIVERED', sourceEventId: event.eventId, effectiveDeadline: null }
  }
  return { type: 'SLA_BREACHED', sourceEventId: event.eventId, effectiveDeadline: new Date(event.data.effectiveDeadline) }
}

/** English, one sentence. */
export function messageOf(type: NotificationType, trackingNumber: string, effectiveDeadline: Date | null): string {
  if (type === 'DELIVERED') return `Parcel ${trackingNumber} was delivered.`
  if (!effectiveDeadline) throw new Error('An SLA_BREACHED notification needs the effective deadline')
  return `Parcel ${trackingNumber} missed its delivery deadline of ${effectiveDeadline.toISOString()}.`
}
