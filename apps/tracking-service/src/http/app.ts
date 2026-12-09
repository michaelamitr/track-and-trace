import { createHttpApp, errorBody, NotFoundError, registerHealthRoutes, type LoggerOption } from '@tt/http'
import type { FastifyInstance, FastifyReply } from 'fastify'
import type { ListQuarantine } from '../application/quarantine.js'
import type { GetAnomalies, GetHistory, GetTracking } from '../application/read-tracking.js'
import type { QuarantinedMessage } from '../db/quarantine.js'
import type { StoredHistoryEntry, TrackingState } from '../domain/tracking-view.js'
import type { TrackingHealthChecks } from '../health.js'
import type { GetMetrics } from '../metrics.js'
import { mapServiceError } from './errors.js'
import {
  AnomaliesResponseSchema,
  ErrorBodySchema,
  HistoryResponseSchema,
  MetricsResponseSchema,
  QuarantineQuerySchema,
  QuarantineResponseSchema,
  ShipmentParamsSchema,
  TrackingResponseSchema,
  type HistoryEntryResponse,
  type QuarantineResponse,
  type TrackingErrorCode,
  type TrackingResponse,
} from './schemas.js'

export type AppDeps = {
  getTracking: GetTracking
  getHistory: GetHistory
  getAnomalies: GetAnomalies
  listQuarantine: ListQuarantine
  getMetrics: GetMetrics
  checks: TrackingHealthChecks
  /** A ready logger (main.ts) or Fastify logger options; tests pass false. */
  logger?: LoggerOption
}

function toTrackingResponse(state: TrackingState, rebuilding: boolean): TrackingResponse {
  return {
    ...state,
    rebuilding,
    lastEventAt: state.lastEventAt.toISOString(),
    deliveredAt: state.deliveredAt?.toISOString() ?? null,
    updatedAt: state.updatedAt.toISOString(),
  }
}

function toEntryResponse(entry: StoredHistoryEntry): HistoryEntryResponse {
  return { ...entry, occurredAt: entry.occurredAt.toISOString(), receivedAt: entry.receivedAt.toISOString() }
}

function toQuarantineResponse(message: QuarantinedMessage): QuarantineResponse['messages'][number] {
  return {
    ...message,
    // Invalid UTF-8 is replaced by U+FFFD; nothing else is changed (also not a BOM).
    rawMessage: message.rawMessage.toString('utf8'),
    detectedAt: message.detectedAt.toISOString(),
  }
}

/** Seconds a client should wait before asking again during a rebuild. */
export const REBUILD_RETRY_AFTER_SECONDS = 5

/**
 * The shipment is not known until its shipment.registered has been processed.
 * During a rebuild it may only not be replayed yet, so a 404 would mislead:
 * 503 REBUILD_IN_PROGRESS with Retry-After instead (ADR-0017 R6).
 */
function unknownShipment(reply: FastifyReply, shipmentId: string, rebuilding: boolean) {
  if (!rebuilding) throw new NotFoundError(`Shipment ${shipmentId} not found.`)
  return reply
    .header('Retry-After', String(REBUILD_RETRY_AFTER_SECONDS))
    .status(503)
    .send(
      errorBody<TrackingErrorCode>(
        'REBUILD_IN_PROGRESS',
        `Shipment ${shipmentId} is not known yet: a rebuild is in progress. Retry later.`,
      ),
    )
}

/** Builds the HTTP app without listening, so tests can use app.inject. */
export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const app = await createHttpApp({
    title: 'Tracking Service',
    description: 'Status, history and anomalies of shipments (docs/tracking-api.md).',
    mapServiceError,
    logger: deps.logger,
  })

  const errorResponses = {
    400: ErrorBodySchema,
    404: ErrorBodySchema,
    500: ErrorBodySchema,
    503: ErrorBodySchema,
  }

  app.get(
    '/tracking/:shipmentId',
    {
      schema: {
        summary: 'Get the current state of a shipment',
        params: ShipmentParamsSchema,
        response: { 200: TrackingResponseSchema, ...errorResponses },
      },
    },
    async (request, reply) => {
      const { shipmentId } = request.params
      const { rebuilding, value: state } = await deps.getTracking(shipmentId)
      if (!state) return unknownShipment(reply, shipmentId, rebuilding)
      return toTrackingResponse(state, rebuilding)
    },
  )

  app.get(
    '/tracking/:shipmentId/history',
    {
      schema: {
        summary: 'Get the ordered history of a shipment',
        params: ShipmentParamsSchema,
        response: { 200: HistoryResponseSchema, ...errorResponses },
      },
    },
    async (request, reply) => {
      const { shipmentId } = request.params
      const { rebuilding, value: history } = await deps.getHistory(shipmentId)
      if (!history) return unknownShipment(reply, shipmentId, rebuilding)
      return { shipmentId: history.shipmentId, events: history.events.map(toEntryResponse), rebuilding }
    },
  )

  app.get(
    '/tracking/:shipmentId/anomalies',
    {
      schema: {
        summary: 'Get the anomalies after delivery and the conflicting copies of a shipment',
        params: ShipmentParamsSchema,
        response: { 200: AnomaliesResponseSchema, ...errorResponses },
      },
    },
    async (request, reply) => {
      const { shipmentId } = request.params
      const { rebuilding, value: anomalies } = await deps.getAnomalies(shipmentId)
      if (!anomalies) return unknownShipment(reply, shipmentId, rebuilding)
      return {
        shipmentId: anomalies.shipmentId,
        afterDelivery: anomalies.afterDelivery.map(toEntryResponse),
        conflicts: anomalies.conflicts.map((conflict) => ({
          ...conflict,
          receivedAt: conflict.receivedAt.toISOString(),
        })),
        rebuilding,
      }
    },
  )

  // Operational, for operators (ADR-0015); no authentication (MVP).
  app.get(
    '/quarantine',
    {
      schema: {
        summary: 'List the messages that Tracking could not process, newest first',
        querystring: QuarantineQuerySchema,
        response: { 200: QuarantineResponseSchema, 400: ErrorBodySchema, 500: ErrorBodySchema, 503: ErrorBodySchema },
      },
    },
    async (request) => {
      const { rebuilding, messages } = await deps.listQuarantine(request.query)
      return { messages: messages.map(toQuarantineResponse), rebuilding }
    },
  )

  // Operational (ADR-0017 R7, assignment 15.2); no authentication (MVP). Never 503:
  // without the database `rebuilding` is null, without NATS `consumer` is null.
  app.get(
    '/metrics',
    {
      schema: {
        summary: 'Operational values: rebuild in progress, backlog of the "tracking" consumer',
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
