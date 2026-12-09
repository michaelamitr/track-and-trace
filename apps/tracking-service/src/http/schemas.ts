import { errorBodySchema } from '@tt/http'
import { z } from 'zod'
import { SHIPMENT_STATUSES } from '../domain/shipment-status.js'

const StatusSchema = z.enum(SHIPMENT_STATUSES)

/** Accepted in any letter case; lowercase from here on. */
export const ShipmentParamsSchema = z.object({
  shipmentId: z.uuid().toLowerCase(),
})

// All times are Date.toISOString().
const TimeSchema = z.iso.datetime()

/** In every 200 response of the reads and of GET /quarantine (ADR-0017 R6). */
const RebuildingSchema = z.boolean().meta({
  description:
    'true while a rebuild by event replay has not finished: the data may be incomplete. From the same snapshot as the data.',
})

export const TrackingResponseSchema = z.object({
  shipmentId: z.uuid(),
  trackingNumber: z.string(),
  status: StatusSchema,
  lastLocation: z
    .string()
    .nullable()
    .meta({ description: 'Facility of the event that determined the status; null while REGISTERED.' }),
  lastEventAt: TimeSchema.meta({ description: 'occurredAt of the event that determined the status (business time).' }),
  deliveredAt: TimeSchema.nullable().meta({ description: 'occurredAt of the first DELIVERED.' }),
  updatedAt: TimeSchema.meta({ description: 'When Tracking last processed a message of the shipment.' }),
  rebuilding: RebuildingSchema,
})

export type TrackingResponse = z.infer<typeof TrackingResponseSchema>

export const HistoryEntrySchema = z.object({
  eventId: z.uuid(),
  eventType: z.string(),
  status: StatusSchema,
  occurredAt: TimeSchema,
  receivedAt: TimeSchema,
  facilityId: z.string().nullable(),
  isAnomaly: z.boolean(),
})

export type HistoryEntryResponse = z.infer<typeof HistoryEntrySchema>

export const HistoryResponseSchema = z.object({
  shipmentId: z.uuid(),
  events: z.array(HistoryEntrySchema),
  rebuilding: RebuildingSchema,
})

export const AnomaliesResponseSchema = z.object({
  shipmentId: z.uuid(),
  afterDelivery: z.array(HistoryEntrySchema),
  conflicts: z.array(
    z.object({
      eventId: z.uuid(),
      streamSequence: z.int().positive(),
      receivedAt: TimeSchema,
      differingFields: z.array(z.string()),
    }),
  ),
  rebuilding: RebuildingSchema,
})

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
      detectedAt: TimeSchema.meta({ description: 'When Tracking wrote the message to the quarantine (processing time).' }),
    }),
  ),
  rebuilding: RebuildingSchema,
})

export type QuarantineResponse = z.infer<typeof QuarantineResponseSchema>

/** Tracking's own error code: an unknown shipment while a rebuild is in progress (ADR-0017 R6). */
export const TRACKING_ERROR_CODES = ['REBUILD_IN_PROGRESS'] as const

export type TrackingErrorCode = (typeof TRACKING_ERROR_CODES)[number]

export const ErrorBodySchema = errorBodySchema(TRACKING_ERROR_CODES)

const CountSchema = z.int().nonnegative()

/** GET /metrics (ADR-0017 R7); fields may be added, none removed. */
export const MetricsResponseSchema = z.object({
  rebuilding: z.boolean().nullable().meta({
    description:
      'true while a rebuild by event replay has not finished; null when the database is unavailable or does not answer in time.',
  }),
  consumer: z
    .object({
      name: z.string(),
      pending: CountSchema.meta({ description: 'Messages not yet delivered to the consumer (num_pending).' }),
      ackPending: CountSchema.meta({ description: 'Delivered, not yet acked (num_ack_pending).' }),
      redelivered: CountSchema.meta({ description: 'Messages delivered more than once (num_redelivered).' }),
    })
    .nullable()
    .meta({ description: 'The durable consumer "tracking"; null when NATS is not connected or does not answer within 1 s.' }),
})
