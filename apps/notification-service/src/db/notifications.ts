import type pg from 'pg'
import type { NotificationStatus, NotificationType, Recipient } from '../domain/notification.js'

type Queryable = Pick<pg.Pool | pg.PoolClient, 'query'>

/**
 * Upserts the shipment's row and returns its recipient (null until the
 * registration is processed). `registration` is stored only if none is stored
 * yet: a repeated registration changes nothing.
 *
 * Always ON CONFLICT DO UPDATE, never DO NOTHING: the update locks the row until
 * the end of the transaction, so every message about one shipment waits for the
 * one in progress, also in another instance (ADR-0019). After that wait,
 * RETURNING gives the row as the other transaction committed it, and every later
 * statement of this transaction sees that transaction's notifications.
 */
export async function lockShipment(db: Queryable, shipmentId: string, registration: Recipient | null): Promise<Recipient | null> {
  const { rows } = await db.query<{ recipient_id: string | null; tracking_number: string | null }>(
    `INSERT INTO notification_shipments (shipment_id, recipient_id, tracking_number)
     VALUES ($1, $2, $3)
     ON CONFLICT (shipment_id) DO UPDATE
        SET recipient_id    = COALESCE(notification_shipments.recipient_id, EXCLUDED.recipient_id),
            tracking_number = COALESCE(notification_shipments.tracking_number, EXCLUDED.tracking_number)
     RETURNING recipient_id, tracking_number`,
    [shipmentId, registration?.recipientId ?? null, registration?.trackingNumber ?? null],
  )
  const row = rows[0]!
  return row.recipient_id === null ? null : { recipientId: row.recipient_id, trackingNumber: row.tracking_number! }
}

export type NewNotification = {
  notificationId: string
  shipmentId: string
  type: NotificationType
  sourceEventId: string
  effectiveDeadline: Date | null
  createdAt: Date
  /** null: PENDING_RECIPIENT; otherwise SENT at createdAt. */
  sent: (Recipient & { message: string }) | null
}

/**
 * Inserts the notification unless the shipment already has one of its type
 * (N1, UNIQUE (shipment_id, type)). Returns true if inserted.
 */
export async function insertNotificationIfNew(db: Queryable, notification: NewNotification): Promise<boolean> {
  const { sent } = notification
  const result = await db.query(
    `INSERT INTO notifications
       (notification_id, shipment_id, type, status, recipient_id, tracking_number, message,
        source_event_id, effective_deadline, created_at, sent_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     ON CONFLICT (shipment_id, type) DO NOTHING`,
    [
      notification.notificationId,
      notification.shipmentId,
      notification.type,
      sent ? 'SENT' : 'PENDING_RECIPIENT',
      sent?.recipientId ?? null,
      sent?.trackingNumber ?? null,
      sent?.message ?? null,
      notification.sourceEventId,
      notification.effectiveDeadline,
      notification.createdAt,
      sent ? notification.createdAt : null,
    ],
  )
  return result.rowCount === 1
}

export type PendingNotification = {
  notificationId: string
  type: NotificationType
  sourceEventId: string
  effectiveDeadline: Date | null
}

/** The shipment's PENDING_RECIPIENT notifications; the caller holds the shipment's lock. */
export async function findPending(db: Queryable, shipmentId: string): Promise<PendingNotification[]> {
  const { rows } = await db.query<{
    notification_id: string
    type: NotificationType
    source_event_id: string
    effective_deadline: Date | null
  }>(
    `SELECT notification_id, type, source_event_id, effective_deadline
       FROM notifications
      WHERE shipment_id = $1 AND status = 'PENDING_RECIPIENT'
      ORDER BY created_at, notification_id`,
    [shipmentId],
  )
  return rows.map((row) => ({
    notificationId: row.notification_id,
    type: row.type,
    sourceEventId: row.source_event_id,
    effectiveDeadline: row.effective_deadline,
  }))
}

/** Marks a pending notification SENT; a SENT one is never changed. */
export async function markSent(
  db: Queryable,
  notificationId: string,
  sent: Recipient & { message: string; sentAt: Date },
): Promise<void> {
  await db.query(
    `UPDATE notifications
        SET status = 'SENT', recipient_id = $2, tracking_number = $3, message = $4, sent_at = $5
      WHERE notification_id = $1 AND status = 'PENDING_RECIPIENT'`,
    [notificationId, sent.recipientId, sent.trackingNumber, sent.message, sent.sentAt],
  )
}

export type Notification = {
  notificationId: string
  type: NotificationType
  status: NotificationStatus
  recipientId: string | null
  trackingNumber: string | null
  message: string | null
  sourceEventId: string
  createdAt: Date
  sentAt: Date | null
}

type NotificationRow = {
  notification_id: string | null
  type: NotificationType
  status: NotificationStatus
  recipient_id: string | null
  tracking_number: string | null
  message: string | null
  source_event_id: string
  created_at: Date
  sent_at: Date | null
}

/**
 * The shipment's notifications, oldest first, in ONE statement; null when the
 * service knows nothing about the shipment (no notification_shipments row, N4).
 */
export async function findShipmentNotifications(db: Queryable, shipmentId: string): Promise<Notification[] | null> {
  const { rows } = await db.query<NotificationRow>(
    `SELECT n.notification_id, n.type, n.status, n.recipient_id, n.tracking_number, n.message,
            n.source_event_id, n.created_at, n.sent_at
       FROM notification_shipments s
       LEFT JOIN notifications n ON n.shipment_id = s.shipment_id
      WHERE s.shipment_id = $1
      ORDER BY n.created_at, n.notification_id`,
    [shipmentId],
  )
  if (rows.length === 0) return null
  return rows
    .filter((row) => row.notification_id !== null)
    .map((row) => ({
      notificationId: row.notification_id!,
      type: row.type,
      status: row.status,
      recipientId: row.recipient_id,
      trackingNumber: row.tracking_number,
      message: row.message,
      sourceEventId: row.source_event_id,
      createdAt: row.created_at,
      sentAt: row.sent_at,
    }))
}

export type NotificationCounts = { sent: number; pendingRecipient: number }

/** Notifications by status in one statement (GET /metrics). */
export async function countNotifications(db: Queryable): Promise<NotificationCounts> {
  const { rows } = await db.query<NotificationCounts>(
    `SELECT count(*) FILTER (WHERE status = 'SENT')::int              AS sent,
            count(*) FILTER (WHERE status = 'PENDING_RECIPIENT')::int AS "pendingRecipient"
       FROM notifications`,
  )
  return { sent: rows[0]!.sent, pendingRecipient: rows[0]!.pendingRecipient }
}
