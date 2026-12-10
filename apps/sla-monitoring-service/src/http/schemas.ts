import { errorBodySchema } from '@tt/http'
import { z } from 'zod'
import { BREACH_REASONS, INCIDENT_STATUSES, RESOLUTIONS, SLA_STATUSES } from '../domain/sla.js'

/** Accepted in any letter case; lowercase from here on. */
export const ShipmentParamsSchema = z.object({
  shipmentId: z.uuid().toLowerCase(),
})

// All times are Date.toISOString().
const TimeSchema = z.iso.datetime()

export const SlaResponseSchema = z.object({
  shipmentId: z.uuid(),
  status: z.enum(SLA_STATUSES).meta({
    description:
      'PENDING: no incident, not delivered on time (yet); may be past the deadline until the next scheduler round. ' +
      'MET: delivered on or before the deadline. BREACHED: incident OPEN. RESOLVED: incident RESOLVED.',
  }),
  expectedDeliveryAt: TimeSchema,
  effectiveDeadline: TimeSchema.meta({ description: 'expectedDeliveryAt + SLA_GRACE_PERIOD at registration.' }),
  deliveredAt: TimeSchema.nullable().meta({ description: 'Earliest occurredAt of a parcel.delivered; null if none is known.' }),
  incident: z
    .object({
      incidentId: z.uuid(),
      reason: z.enum(BREACH_REASONS),
      status: z.enum(INCIDENT_STATUSES),
      detectedAt: TimeSchema.meta({ description: 'When SLA Monitoring opened the incident (processing time).' }),
      resolvedAt: TimeSchema.nullable(),
      resolution: z.enum(RESOLUTIONS).nullable(),
    })
    .nullable(),
})

export type SlaResponse = z.infer<typeof SlaResponseSchema>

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
      detectedAt: TimeSchema.meta({ description: 'When SLA Monitoring wrote the message to the quarantine (processing time).' }),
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
    .meta({ description: 'The durable consumer "sla-monitoring"; null when NATS is not connected or does not answer within 1 s.' }),
  incidents: z
    .object({ open: CountSchema, resolved: CountSchema })
    .nullable()
    .meta({ description: 'Incidents by status; null when the database is unavailable or does not answer in time.' }),
})
