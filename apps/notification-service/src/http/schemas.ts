import { errorBodySchema } from '@tt/http'
import { z } from 'zod'
import { NOTIFICATION_STATUSES, NOTIFICATION_TYPES } from '../domain/notification.js'

/** Accepted in any letter case; lowercase from here on. */
export const ShipmentParamsSchema = z.object({
  shipmentId: z.uuid().toLowerCase(),
})

// All times are Date.toISOString().
const TimeSchema = z.iso.datetime()

export const NotificationsResponseSchema = z.object({
  shipmentId: z.uuid(),
  notifications: z
    .array(
      z.object({
        notificationId: z.uuid(),
        type: z.enum(NOTIFICATION_TYPES),
        status: z.enum(NOTIFICATION_STATUSES).meta({
          description: 'PENDING_RECIPIENT: waiting for the shipment\'s registration (N2). SENT: sent; never changes again.',
        }),
        recipientId: z.string().nullable().meta({ description: 'null while PENDING_RECIPIENT.' }),
        trackingNumber: z.string().nullable().meta({ description: 'null while PENDING_RECIPIENT.' }),
        message: z.string().nullable().meta({ description: 'English, one sentence; null while PENDING_RECIPIENT.' }),
        sourceEventId: z.uuid().meta({ description: 'eventId of the parcel.delivered or sla.breached that created it.' }),
        createdAt: TimeSchema.meta({ description: 'When the service processed that event (processing time).' }),
        sentAt: TimeSchema.nullable().meta({ description: 'When it became SENT; null while PENDING_RECIPIENT.' }),
      }),
    )
    .meta({ description: 'Oldest first; at most one per type (N1). Empty when the shipment is known but has none yet.' }),
})

export type NotificationsResponse = z.infer<typeof NotificationsResponseSchema>

export const QUARANTINE_REASONS = ['INVALID', 'PROCESSING_FAILED'] as const

export const QuarantineQuerySchema = z.object({
  reason: z.enum(QUARANTINE_REASONS).optional().meta({ description: 'Only messages with this reason. Default: all.' }),
  limit: z.coerce.number().int().min(1).max(200).default(50).meta({ description: '1–200, default 50.' }),
})

export const QuarantineResponseSchema = z.object({
  messages: z.array(
    z.object({
      id: z.int().positive(),
      reason: z.enum(QUARANTINE_REASONS),
      subject: z.string(),
      streamSequence: z.int().positive(),
      eventId: z.uuid().nullable(),
      shipmentId: z.uuid().nullable(),
      details: z.string(),
      rawMessage: z
        .string()
        .meta({ description: 'The message as received, decoded as UTF-8 with invalid bytes replaced; may not be JSON.' }),
      detectedAt: TimeSchema.meta({ description: 'When Notification wrote the message to the quarantine (processing time).' }),
    }),
  ),
})

export type QuarantineResponse = z.infer<typeof QuarantineResponseSchema>

export const ErrorBodySchema = errorBodySchema()

const CountSchema = z.int().nonnegative()

/** GET /metrics; fields may be added, none removed. */
export const MetricsResponseSchema = z.object({
  consumer: z
    .object({
      name: z.string(),
      pending: CountSchema.meta({ description: 'Messages not yet delivered to the consumer (num_pending).' }),
      ackPending: CountSchema.meta({ description: 'Delivered, not yet acked (num_ack_pending).' }),
      redelivered: CountSchema.meta({ description: 'Messages delivered more than once (num_redelivered).' }),
    })
    .nullable()
    .meta({ description: 'The durable consumer "notification"; null when NATS is not connected or does not answer within 1 s.' }),
  notifications: z
    .object({ sent: CountSchema, pendingRecipient: CountSchema })
    .nullable()
    .meta({ description: 'Notifications by status; null when the database is unavailable or does not answer in time.' }),
})
