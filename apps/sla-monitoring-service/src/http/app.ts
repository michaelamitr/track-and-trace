import { createHttpApp, NotFoundError, registerHealthRoutes, type LoggerOption } from '@tt/http'
import type { FastifyInstance } from 'fastify'
import type { ListQuarantine } from '../application/quarantine.js'
import type { GetSla } from '../application/read-sla.js'
import type { QuarantinedMessage } from '../db/quarantine.js'
import type { SlaState } from '../db/sla-state.js'
import { slaStatus } from '../domain/sla.js'
import type { SlaHealthChecks } from '../health.js'
import type { GetMetrics } from '../metrics.js'
import { mapServiceError } from './errors.js'
import {
  ErrorBodySchema,
  MetricsResponseSchema,
  QuarantineQuerySchema,
  QuarantineResponseSchema,
  ShipmentParamsSchema,
  SlaResponseSchema,
  type QuarantineResponse,
  type SlaResponse,
} from './schemas.js'

export type AppDeps = {
  getSla: GetSla
  listQuarantine: ListQuarantine
  getMetrics: GetMetrics
  checks: SlaHealthChecks
  /** A ready logger (main.ts) or Fastify logger options; tests pass false. */
  logger?: LoggerOption
}

export function toSlaResponse({ shipment, incident }: SlaState): SlaResponse {
  return {
    shipmentId: shipment.shipmentId,
    status: slaStatus(shipment, incident),
    // findSlaState returns registered shipments only.
    expectedDeliveryAt: shipment.expectedDeliveryAt!.toISOString(),
    effectiveDeadline: shipment.effectiveDeadline!.toISOString(),
    deliveredAt: shipment.deliveredAt?.toISOString() ?? null,
    incident: incident && {
      incidentId: incident.incidentId,
      reason: incident.reason,
      status: incident.status,
      detectedAt: incident.detectedAt.toISOString(),
      resolvedAt: incident.resolvedAt?.toISOString() ?? null,
      resolution: incident.resolution,
    },
  }
}

function toQuarantineResponse(message: QuarantinedMessage): QuarantineResponse['messages'][number] {
  return {
    ...message,
    // Invalid UTF-8 is replaced by U+FFFD; nothing else is changed.
    rawMessage: message.rawMessage.toString('utf8'),
    detectedAt: message.detectedAt.toISOString(),
  }
}

/** Builds the HTTP app without listening, so tests can use app.inject. */
export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const app = await createHttpApp({
    title: 'SLA Monitoring Service',
    description: 'SLA status and incidents of shipments (docs/sla-api.md).',
    mapServiceError,
    logger: deps.logger,
  })

  app.get(
    '/sla/:shipmentId',
    {
      schema: {
        summary: 'Get the SLA status and the incident of a shipment',
        params: ShipmentParamsSchema,
        response: { 200: SlaResponseSchema, 400: ErrorBodySchema, 404: ErrorBodySchema, 500: ErrorBodySchema, 503: ErrorBodySchema },
      },
    },
    async (request) => {
      const { shipmentId } = request.params
      const state = await deps.getSla(shipmentId)
      if (!state) throw new NotFoundError(`Shipment ${shipmentId} not found.`)
      return toSlaResponse(state)
    },
  )

  // Operational, for operators (ADR-0015); no authentication (MVP).
  app.get(
    '/quarantine',
    {
      schema: {
        summary: 'List the messages that SLA Monitoring could not process, newest first',
        querystring: QuarantineQuerySchema,
        response: { 200: QuarantineResponseSchema, 400: ErrorBodySchema, 500: ErrorBodySchema, 503: ErrorBodySchema },
      },
    },
    async (request) => ({ messages: (await deps.listQuarantine(request.query)).map(toQuarantineResponse) }),
  )

  // Operational (assignment 15.2); no authentication (MVP). Never 503: without the
  // database `incidents` is null, without NATS `consumer` is null.
  app.get(
    '/metrics',
    {
      schema: {
        summary: 'Operational values: backlog of the "sla-monitoring" consumer, incidents by status',
        response: { 200: MetricsResponseSchema, 500: ErrorBodySchema },
      },
    },
    async () => deps.getMetrics(),
  )

  // ADR-0012: requests need only the database; without NATS the data only grows stale.
  registerHealthRoutes(app, {
    required: { database: deps.checks.database },
    informational: { nats: deps.checks.nats },
    readySummary: 'The database is reachable; NATS is reported only',
  })

  return app
}
