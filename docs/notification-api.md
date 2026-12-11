# Notification API

The HTTP contract of the Notification Service
([`apps/notification-service`](../apps/notification-service/src)). The rules are decided in
[ADR-0019](adr/0019-notification-service.md), readiness in
[ADR-0012](adr/0012-readiness-reflects-request-path.md), the consumed events in [EVENTS.md](../EVENTS.md).

Default address `http://127.0.0.1:3005`. The OpenAPI document and Swagger UI are served at `/docs`
(JSON at `/docs/json`). The service reads only its own database, `notification_db`, to answer a
request.

## How notifications are made

- `parcel.delivered` → a `DELIVERED` notification; `sla.breached` → an `SLA_BREACHED` notification.
- **At most one per shipment and type** (N1): a duplicate copy, a redelivery, a second delivery scan
  or a second incident creates nothing more.
- **Waiting for the recipient** (N2): the recipient and the tracking number come from
  `shipment.registered`. Until it is processed, a notification is `PENDING_RECIPIENT`; the
  registration sends it.
- **Sending is simulated**: the notification is stored as `SENT` and the service writes one log line
  `notification sent` after the commit (see [Log](#log)).
- A sent notification never changes. A resolved SLA incident publishes no event, so no correction is
  sent.
- The first start processes the whole stream and sends notifications for its history (a simulation).

## GET /notifications/:shipmentId

The notifications of a shipment, oldest first.

```json
{
  "shipmentId": "0d40c8bb-e48f-4311-9223-1a54a7e197e4",
  "notifications": [
    {
      "notificationId": "7c9e6679-7425-40de-944b-e07fc1f90ae7",
      "type": "SLA_BREACHED",
      "status": "SENT",
      "recipientId": "CUST-42",
      "trackingNumber": "PF-4821093375",
      "message": "Parcel PF-4821093375 missed its delivery deadline of 2026-10-29T16:15:00.000Z.",
      "sourceEventId": "e3b0c442-98fc-4c14-9afb-f4c8996fb924",
      "createdAt": "2026-10-29T16:15:04.871Z",
      "sentAt": "2026-10-29T16:15:04.871Z"
    },
    {
      "notificationId": "4d36957b-6c2b-47e0-b784-13a9b00c0b67",
      "type": "DELIVERED",
      "status": "SENT",
      "recipientId": "CUST-42",
      "trackingNumber": "PF-4821093375",
      "message": "Parcel PF-4821093375 was delivered.",
      "sourceEventId": "5b3f7d0e-2c1a-4e8b-9f6d-3a2b1c0d9e8f",
      "createdAt": "2026-10-29T16:40:12.003Z",
      "sentAt": "2026-10-29T16:40:12.003Z"
    }
  ]
}
```

| Field | Type | Meaning |
|---|---|---|
| `shipmentId` | UUID | Lowercase; accepted in any letter case. |
| `notifications` | array | Oldest first; at most one per `type`. Empty when the shipment is known but has none yet. |
| `notificationId` | UUID | |
| `type` | `DELIVERED` \| `SLA_BREACHED` | From `parcel.delivered` or `sla.breached`. |
| `status` | `PENDING_RECIPIENT` \| `SENT` | Pending: the shipment's registration has not been processed yet. |
| `recipientId`, `trackingNumber` | string \| `null` | From `shipment.registered`; `null` while pending. |
| `message` | string \| `null` | English, one sentence; `null` while pending. |
| `sourceEventId` | UUID | `eventId` of the event that created the notification. |
| `createdAt` | ISO 8601, UTC | When the service processed that event (processing time). |
| `sentAt` | ISO 8601, UTC \| `null` | When it became `SENT`: `createdAt` if the recipient was known, otherwise when the registration was processed. |

All times are `Date.toISOString()` (UTC, milliseconds). The response is read in one SQL statement.

| Status | `error.code` | Meaning |
|---|---|---|
| `200` | | The service knows the shipment (from any of its events), with or without notifications. |
| `400` | `VALIDATION_ERROR` | `shipmentId` is not a UUID. |
| `404` | `NOT_FOUND` | The service knows nothing about the shipment: no registration, delivery or breach of it has been processed. |
| `503` | `DEPENDENCY_UNAVAILABLE` | The database is unavailable or a statement hit its time limit. Retry later. |
| `500` | `INTERNAL_ERROR` | Unexpected error. |

The error body has the same shape as in the [Shipment API](shipment-api.md#error-body).

## GET /quarantine (operational)

Messages that Notification could not process, newest first, exactly as
[SLA Monitoring's](sla-api.md#get-quarantine-operational) (`reason`, `limit` 1–200, default 50; the
same fields and status codes).

## GET /metrics (operational)

```json
{
  "consumer": { "name": "notification", "pending": 0, "ackPending": 0, "redelivered": 0 },
  "notifications": { "sent": 11, "pendingRecipient": 0 }
}
```

| Field | Meaning |
|---|---|
| `consumer` | The durable consumer `notification`, as in [Tracking](tracking-api.md#get-metrics-operational); `null` when NATS is not connected or does not answer within 1 second. |
| `notifications` | Notifications by status; `null` when the database is unavailable or does not answer in time. A `pendingRecipient` that stays above 0 means shipments whose registration never arrived. |

Never `503`; `500` only for an unexpected error. No authentication (MVP). Fields may be added, none removed.

## Health

As in Tracking: `GET /health/live`; `GET /health/ready` is `200` when a database query works, with
`checks.nats` reported only.

## Configuration

| Variable | Default | |
|---|---|---|
| `NOTIFICATION_DATABASE_URL` | (required) | Runtime role `notification_service` (data only). |
| `NOTIFICATION_MIGRATIONS_DATABASE_URL` | (required for migrations) | Role `notification_owner`, used only by `pnpm db:migrate`. |
| `NOTIFICATION_OWNER_PASSWORD`, `NOTIFICATION_SERVICE_PASSWORD` | (required by compose) | Read when [`04-notification.sh`](../infra/postgres/init/04-notification.sh) creates the roles; its header says how to run it on an existing volume. |
| `NOTIFICATION_PORT` | `3005` | |
| `HOST`, `NATS_URL` | `127.0.0.1`, `nats://localhost:4222` | Shared with the other services. |

An invalid value ends the start with a configuration error. Startup, waiting for NATS, the
consumer and setup checks ("Run `pnpm nats:setup` first.") and the 8-second shutdown are as in
SLA Monitoring, without a scheduler or an outbox; two instances are safe (ADR-0019).

## Log

| Level | `msg` | Fields |
|---|---|---|
| info | `notification sent` | `notificationId`, `shipmentId`, `type`, `recipientId`, `sourceEventId`; written after the commit, once per notification |
| info | `event handled` | `eventId`, `eventType`, `shipmentId`, `correlationId`, `streamSequence`, `outcome` (`registration` \| `sent` \| `pending` \| `exists`), `notificationId` |
| debug | `notification of this type exists, skipped` | `eventId`, `shipmentId`, `type` |

A crash between the commit and `notification sent` loses that line (the notification stays `SENT`);
a redelivery never writes it again. The consumer's failure handling logs as in Tracking.
