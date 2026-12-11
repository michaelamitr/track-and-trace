import { randomUUID } from 'node:crypto'
import { withTransaction } from '@tt/db'
import type pg from 'pg'
import type { Clock } from '../clock.js'
import { findPending, insertNotificationIfNew, lockShipment, markSent } from '../db/notifications.js'
import {
  messageOf,
  notificationRequestOf,
  type NotificationEvent,
  type NotificationType,
  type NotifyingEvent,
} from '../domain/notification.js'

/** A notification that this transaction marked SENT; logged as "notification sent" after the commit. */
export type SentNotification = {
  notificationId: string
  shipmentId: string
  type: NotificationType
  recipientId: string
  sourceEventId: string
}

export type ProcessEventResult =
  /** shipment.registered: the recipient is stored (or was already); `sent` are the pending ones it completed. */
  | { outcome: 'registration'; sent: SentNotification[] }
  /** A new notification, SENT at once (the recipient was known). */
  | { outcome: 'sent'; notificationId: string; sent: [SentNotification] }
  /** A new notification waiting for the registration (N2). */
  | { outcome: 'pending'; notificationId: string; sent: [] }
  /** The shipment already has a notification of this type (N1): nothing written. */
  | { outcome: 'exists'; type: NotificationType; sent: [] }

export type ProcessEvent = (event: NotificationEvent) => Promise<ProcessEventResult>

/**
 * Processes one message in one transaction (ADR-0019); the promise resolves only
 * after the commit, so the caller can log what was sent and then ack. Every
 * message first upserts and locks its shipment's row (lockShipment), so two
 * messages about one shipment never interleave, also in two instances.
 */
export function createProcessEvent(deps: { pool: pg.Pool; clock: Clock; newId?: () => string }): ProcessEvent {
  const newId = deps.newId ?? randomUUID
  return function processEvent(event) {
    return withTransaction(deps.pool, async (client): Promise<ProcessEventResult> => {
      const now = deps.clock.now()
      if (event.eventType === 'shipment.registered') {
        const recipient = await lockShipment(client, event.shipmentId, {
          recipientId: event.data.recipientId,
          trackingNumber: event.data.trackingNumber,
        })
        // The stored recipient: the first registration's, also when this one is a repeat.
        return { outcome: 'registration', sent: await sendPending(client, event.shipmentId, recipient!, now) }
      }
      return notify(client, event, now)
    })
  }

  async function notify(client: pg.PoolClient, event: NotifyingEvent, now: Date): Promise<ProcessEventResult> {
    const recipient = await lockShipment(client, event.shipmentId, null)
    const request = notificationRequestOf(event)
    const notificationId = newId()
    const sent = recipient && {
      ...recipient,
      message: messageOf(request.type, recipient.trackingNumber, request.effectiveDeadline),
    }
    const inserted = await insertNotificationIfNew(client, {
      notificationId,
      shipmentId: event.shipmentId,
      ...request,
      createdAt: now,
      sent,
    })
    if (!inserted) return { outcome: 'exists', type: request.type, sent: [] }
    if (!recipient) return { outcome: 'pending', notificationId, sent: [] }
    return {
      outcome: 'sent',
      notificationId,
      sent: [
        {
          notificationId,
          shipmentId: event.shipmentId,
          type: request.type,
          recipientId: recipient.recipientId,
          sourceEventId: request.sourceEventId,
        },
      ],
    }
  }
}

/** Every PENDING_RECIPIENT notification of the shipment becomes SENT (N2); the caller holds the lock. */
async function sendPending(
  client: pg.PoolClient,
  shipmentId: string,
  recipient: { recipientId: string; trackingNumber: string },
  now: Date,
): Promise<SentNotification[]> {
  const sent: SentNotification[] = []
  for (const pending of await findPending(client, shipmentId)) {
    await markSent(client, pending.notificationId, {
      ...recipient,
      message: messageOf(pending.type, recipient.trackingNumber, pending.effectiveDeadline),
      sentAt: now,
    })
    sent.push({
      notificationId: pending.notificationId,
      shipmentId,
      type: pending.type,
      recipientId: recipient.recipientId,
      sourceEventId: pending.sourceEventId,
    })
  }
  return sent
}
