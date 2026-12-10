# SLA Monitoring API

The HTTP contract of the SLA Monitoring Service
([`apps/sla-monitoring-service`](../apps/sla-monitoring-service/src)). The rules are decided in
[ADR-0018](adr/0018-sla-monitoring.md), readiness in
[ADR-0012](adr/0012-readiness-reflects-request-path.md), the event `sla.breached` in
[EVENTS.md](../EVENTS.md#slabreached).

Default address `http://127.0.0.1:3004`. The OpenAPI document and Swagger UI are served at `/docs`
(JSON at `/docs/json`). The service reads only its own database, `sla_db`, to answer a request.

## How the SLA is evaluated

- **Effective deadline** = `expectedDeliveryAt` + `SLA_GRACE_PERIOD`, computed when
  `shipment.registered` is processed and stored; a later change of the grace period does not change it.
- **Delivery time** = the earliest `occurredAt` of a `parcel.delivered` (business time, not when it was
  received). Delivered on or before the effective deadline is on time.
- **Delivered late**: an incident `DELIVERED_LATE` is opened when the delivery is processed.
- **Not delivered in time**: a scheduler inside the service checks the deadlines every
  `SLA_CHECK_INTERVAL`, but only while the consumer has caught up with the stream and NATS is
  connected, so that a delivery still waiting in the stream is never reported as missing.
- At most one incident per shipment, and one `sla.breached` per incident. If a delivery that
  happened on time is reported later, the incident is **resolved** (`DELIVERED_ON_TIME_LATE_DATA`); no
  event is published for that.

## GET /sla/:shipmentId

The SLA status of a registered shipment and its incident.

```json
{
  "shipmentId": "0d40c8bb-e48f-4311-9223-1a54a7e197e4",
  "status": "BREACHED",
  "expectedDeliveryAt": "2026-10-29T16:00:00.000Z",
  "effectiveDeadline": "2026-10-29T16:15:00.000Z",
  "deliveredAt": null,
  "incident": {
    "incidentId": "7c9e6679-7425-40de-944b-e07fc1f90ae7",
    "reason": "NOT_DELIVERED_IN_TIME",
    "status": "OPEN",
    "detectedAt": "2026-10-29T16:15:04.512Z",
    "resolvedAt": null,
    "resolution": null
  }
}
```

| Field | Type | Meaning |
|---|---|---|
| `shipmentId` | UUID | Lowercase; accepted in any letter case. |
| `status` | `PENDING` \| `MET` \| `BREACHED` \| `RESOLVED` | See below. |
| `expectedDeliveryAt` | ISO 8601, UTC | From `shipment.registered`. |
| `effectiveDeadline` | ISO 8601, UTC | `expectedDeliveryAt` + the grace period at registration. |
| `deliveredAt` | ISO 8601, UTC \| `null` | Earliest `occurredAt` of a `parcel.delivered`; `null` while none is known. |
| `incident` | object \| `null` | The shipment's incident; `null` if it has none. |
| `incident.reason` | `NOT_DELIVERED_IN_TIME` \| `DELIVERED_LATE` | |
| `incident.status` | `OPEN` \| `RESOLVED` | A resolved incident is never reopened. |
| `incident.detectedAt` | ISO 8601, UTC | When the service opened the incident (processing time); also the `occurredAt` of its `sla.breached`. |
| `incident.resolvedAt` | ISO 8601, UTC \| `null` | When it was resolved. |
| `incident.resolution` | `DELIVERED_ON_TIME_LATE_DATA` \| `null` | A delivery on time was reported after the incident. |

| `status` | Meaning |
|---|---|
| `PENDING` | No incident and not delivered on time (yet). Can be past the deadline until the next scheduler round, or while the consumer is behind or NATS is down. |
| `MET` | Delivered on or before the effective deadline; no incident (AC-09). |
| `BREACHED` | The incident is `OPEN` (AC-08). |
| `RESOLVED` | The incident is `RESOLVED`. |

All times are `Date.toISOString()` (UTC, milliseconds). The response is read in one SQL statement.

| Status | `error.code` | Meaning |
|---|---|---|
| `200` | | The shipment is registered. |
| `400` | `VALIDATION_ERROR` | `shipmentId` is not a UUID. |
| `404` | `NOT_FOUND` | Unknown, or its `shipment.registered` has not been processed yet (even if a delivery is known). |
| `503` | `DEPENDENCY_UNAVAILABLE` | The database is unavailable or a statement hit its time limit. Retry later. |
| `500` | `INTERNAL_ERROR` | Unexpected error. |

The error body has the same shape as in the [Shipment API](shipment-api.md#error-body).

## GET /quarantine (operational)

Messages that SLA Monitoring could not process, newest first, exactly as
[Tracking's](tracking-api.md#get-quarantine-operational) (`reason`, `limit` 1–200, default 50; the same
fields and status codes), but without `rebuilding`:

```json
{ "messages": [ { "id": 1, "reason": "INVALID", "subject": "logistics.parcel.delivered.v1", "streamSequence": 57, "eventId": null, "shipmentId": null, "details": "Not JSON: …", "rawMessage": "{not json", "detectedAt": "2026-12-10T10:14:02.317Z" } ] }
```

## GET /metrics (operational)

```json
{
  "consumer": { "name": "sla-monitoring", "pending": 0, "ackPending": 0, "redelivered": 0 },
  "incidents": { "open": 1, "resolved": 0 }
}
```

| Field | Meaning |
|---|---|
| `consumer` | The durable consumer `sla-monitoring`, as in [Tracking](tracking-api.md#get-metrics-operational); `null` when NATS is not connected or does not answer within 1 second. A `pending` above 0 also means that the scheduler is paused. |
| `incidents` | Incidents by status; `null` when the database is unavailable or does not answer in time. |

Never `503`; `500` only for an unexpected error. No authentication (MVP). Fields may be added, none removed.

## Health

As in Tracking: `GET /health/live`; `GET /health/ready` is `200` when a database query works, with
`checks.nats` reported only.

## Configuration

| Variable | Default | |
|---|---|---|
| `SLA_DATABASE_URL` | (required) | Runtime role `sla_service` (data only). |
| `SLA_MIGRATIONS_DATABASE_URL` | (required for migrations) | Role `sla_owner`, used only by `pnpm db:migrate`. |
| `SLA_OWNER_PASSWORD`, `SLA_SERVICE_PASSWORD` | (required by compose) | Read when [`03-sla.sh`](../infra/postgres/init/03-sla.sh) creates the roles; its header says how to run it on an existing volume. |
| `SLA_GRACE_PERIOD` | `PT15M` | ISO 8601 duration, whole hours, minutes and seconds only (`PT15M`, `PT1H30M`, `PT10S`). Compose sets `PT10S` for the demo. |
| `SLA_CHECK_INTERVAL` | `PT10S` | Same format, not zero. Pause between two scheduler rounds. |
| `SLA_MONITORING_PORT` | `3004` | |
| `HOST`, `NATS_URL` | `127.0.0.1`, `nats://localhost:4222` | Shared with the other services. |

An invalid value ends the start with a configuration error. Startup, waiting for NATS, the
consumer and setup checks ("Run `pnpm nats:setup` first.") and the 8-second shutdown are as in
Tracking, without an instance lock: two instances are safe (ADR-0018). The shutdown stops the
scheduler, the consumer and the outbox relay, each finishing its transaction in progress.

## Log

| Level | `msg` | Fields |
|---|---|---|
| info | `event handled` | `eventId`, `eventType`, `shipmentId`, `correlationId`, `streamSequence`, `result` (`stored` \| `unchanged`), `incident` (`opened` \| `updated` \| `resolved` \| `null`), `incidentId` |
| info | `SLA incident opened` | `shipmentId`, `incidentId`, `reason` (scheduler) |
| debug | `deadline check skipped: consumer not caught up` | |
| warn | `deadline check failed, will retry` | `err`: the database is unavailable; the next round tries again |

The consumer's failure handling and the outbox relay log as in Tracking and Shipment.
