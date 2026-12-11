import { createHttpApp, NotFoundError, registerHealthRoutes, type LoggerOption } from '@tt/http'
import type { FastifyInstance } from 'fastify'
import type { ListQuarantine } from '../application/quarantine.js'
import type { GetNotifications } from '../application/read-notifications.js'
import type { Notification } from '../db/notifications.js'
import type { QuarantinedMessage } from '../db/quarantine.js'
import type { NotificationHealthChecks } from '../health.js'
import type { GetMetrics } from '../metrics.js'
import { mapServiceError } from './errors.js'
import {
  ErrorBodySchema,
  MetricsResponseSchema,
  NotificationsResponseSchema,
  QuarantineQuerySchema,
  QuarantineResponseSchema,
  ShipmentParamsSchema,
  type NotificationsResponse,
  type QuarantineResponse,
} from './schemas.js'

export type AppDeps = {
  getNotifications: GetNotifications
  listQuarantine: ListQuarantine
  getMetrics: GetMetrics
  checks: NotificationHealthChecks
  /** A ready logger (main.ts) or Fastify logger options; tests pass false. */
  logger?: LoggerOption
}

function toNotificationResponse(notification: Notification): NotificationsResponse['notifications'][number] {
  return {
    ...notification,
    createdAt: notification.createdAt.toISOString(),
    sentAt: notification.sentAt?.toISOString() ?? null,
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
    title: 'Notification Service',
    description: 'Simulated notifications of shipments (docs/notification-api.md).',
    mapServiceError,
    logger: deps.logger,
  })

  app.get(
    '/notifications/:shipmentId',
    {
      schema: {
        summary: 'List the notifications of a shipment, oldest first',
        params: ShipmentParamsSchema,
        response: {
          200: NotificationsResponseSchema,
          400: ErrorBodySchema,
          404: ErrorBodySchema,
          500: ErrorBodySchema,
          503: ErrorBodySchema,
        },
      },
    },
    async (request) => {
      const { shipmentId } = request.params
      const notifications = await deps.getNotifications(shipmentId)
      // N4: 404 only when nothing about the shipment is known; known without notifications: [].
      if (!notifications) throw new NotFoundError(`Shipment ${shipmentId} not found.`)
      return { shipmentId, notifications: notifications.map(toNotificationResponse) }
    },
  )

  // Operational, for operators (ADR-0015); no authentication (MVP).
  app.get(
    '/quarantine',
    {
      schema: {
        summary: 'List the messages that Notification could not process, newest first',
        querystring: QuarantineQuerySchema,
        response: { 200: QuarantineResponseSchema, 400: ErrorBodySchema, 500: ErrorBodySchema, 503: ErrorBodySchema },
      },
    },
    async (request) => ({ messages: (await deps.listQuarantine(request.query)).map(toQuarantineResponse) }),
  )

  // Operational (assignment 15.2); no authentication (MVP). Never 503: without the
  // database `notifications` is null, without NATS `consumer` is null.
  app.get(
    '/metrics',
    {
      schema: {
        summary: 'Operational values: backlog of the "notification" consumer, notifications by status',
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
