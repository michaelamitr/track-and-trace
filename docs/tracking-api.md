# Tracking API

The HTTP contract of the Tracking Service
([`apps/tracking-service`](../apps/tracking-service/src)). How the read model is stored is decided
in [ADR-0014](adr/0014-tracking-stores-every-message.md), readiness in
[ADR-0012](adr/0012-readiness-reflects-request-path.md). The status rules are in
[tracking-projection.md](tracking-projection.md), the events in [EVENTS.md](../EVENTS.md).

Default address `http://127.0.0.1:3003`. The OpenAPI document and Swagger UI are served at
`/docs` (JSON at `/docs/json`).

The service only reads its own database, `tracking_db`. It never calls NATS or another service
to answer a request.

## Eventual consistency

The read model is written by the consumer, not by the request that created the data. A scan
accepted by Scan Ingestion (`202`) or a shipment registered by the Shipment Service (`201`)
appears here only after Tracking has processed the event. Until then a `GET` returns the
previous state, or `404` for a shipment whose `shipment.registered` has not been processed yet.

## Known shipments

A shipment is known once its `shipment.registered` event has been processed. Scans that arrive
before the registration are stored and evaluated when it arrives
([AC-11](acceptance-scenarios.md)); until then every endpoint answers `404` for that shipment,
even though scans for it exist.

## Reads

The same for all three read endpoints:

- `shipmentId` is accepted in any letter case; IDs in responses are lowercase.
- All times in responses are ISO 8601 in UTC with milliseconds (`Date.toISOString()`), however the
  event wrote them: `09:30:00Z` is returned as `09:30:00.000Z`. Fractions finer than a millisecond
  are dropped.
- A response is one consistent snapshot of the read model (a single SQL statement); it never mixes
  rows from before and after a message was processed. Two requests can see different snapshots.
- Every `200` has `rebuilding` (see [During a rebuild](#during-a-rebuild)).

## GET /tracking/:shipmentId

The current state of a shipment.

Response body for `200`:

```json
{
  "shipmentId": "0d40c8bb-e48f-4311-9223-1a54a7e197e4",
  "trackingNumber": "PF-4821093375",
  "status": "AT_HUB",
  "lastLocation": "DEPOT-BRNO",
  "lastEventAt": "2026-10-28T09:30:00.000Z",
  "deliveredAt": null,
  "updatedAt": "2026-10-28T09:31:13.204Z",
  "rebuilding": false
}
```

| Field | Type | Meaning |
|---|---|---|
| `shipmentId` | UUID | The shipment. |
| `trackingNumber` | string | From `shipment.registered`. |
| `status` | `REGISTERED` \| `ACCEPTED` \| `AT_HUB` \| `OUT_FOR_DELIVERY` \| `DELIVERED` | Current status (R3, R4). |
| `lastLocation` | string \| `null` | `facilityId` of the event that determined the status. `null` while the status is `REGISTERED`. |
| `lastEventAt` | ISO 8601, UTC | `occurredAt` of the event that determined the status. Business time. |
| `deliveredAt` | ISO 8601, UTC \| `null` | `occurredAt` of the first `DELIVERED`. `null` before delivery. |
| `updatedAt` | ISO 8601, UTC | When Tracking last processed a message for this shipment. Processing time. |
| `rebuilding` | boolean | `true` while a rebuild has not finished: the data may be incomplete. Also in the history, the anomalies and `GET /quarantine`. |

The fields `status` to `deliveredAt` are the output of `project()`
([tracking-projection.md](tracking-projection.md#output-of-project)).

### `lastEventAt` vs `updatedAt`

`lastEventAt` says when the shipment last physically moved (scan time, `occurredAt`).
`updatedAt` says when Tracking last processed an event of the shipment. Together they help to
find out why a shipment stopped updating:

| `lastEventAt` | `updatedAt` | Likely meaning |
|---|---|---|
| old | recent | Tracking processes events for the shipment, but none moved it forward: duplicates, a late scan ordered earlier in the history (R6) or an anomaly after delivery (R5). Check the history. |
| old | old | No new events reached Tracking. Either the parcel is not being scanned, or Tracking is not processing (check `GET /health/ready`, its `nats` check and the consumer's pending messages). If other shipments have a recent `updatedAt`, Tracking is working. |
| recent | much later than `lastEventAt` | The scan reached Tracking late (scanner offline, retries, or Tracking was catching up). Compare `occurredAt` and `receivedAt` in the history. |

## GET /tracking/:shipmentId/history

The ordered history of a shipment, in R2 order (`occurredAt`, then lifecycle phase, then
`eventId`), never in arrival order. Every unique event appears once (R1), including anomalies.

Response body for `200`:

```json
{
  "shipmentId": "0d40c8bb-e48f-4311-9223-1a54a7e197e4",
  "events": [
    {
      "eventId": "5b3f7d0e-2c1a-4e8b-9f6d-3a2b1c0d9e8f",
      "eventType": "shipment.registered",
      "status": "REGISTERED",
      "occurredAt": "2026-10-28T08:00:00.000Z",
      "receivedAt": "2026-10-28T08:00:00.000Z",
      "facilityId": null,
      "isAnomaly": false
    },
    {
      "eventId": "4d36957b-6c2b-47e0-b784-13a9b00c0b67",
      "eventType": "parcel.arrived_at_hub",
      "status": "AT_HUB",
      "occurredAt": "2026-10-28T09:30:00.000Z",
      "receivedAt": "2026-10-28T09:31:12.000Z",
      "facilityId": "DEPOT-BRNO",
      "isAnomaly": false
    }
  ],
  "rebuilding": false
}
```

Each entry is a `HistoryEntry` of `project()`:

| Field | Type | Meaning |
|---|---|---|
| `eventId` | UUID | ID of the event. |
| `eventType` | string | Type of the event. |
| `status` | string | Status that the event type maps to, also for anomalies. |
| `occurredAt` | ISO 8601, UTC | When the event physically happened. |
| `receivedAt` | ISO 8601, UTC | When the system accepted the event; the earliest copy if it was retried (R1). |
| `facilityId` | string \| `null` | Facility of the scan. `null` for `shipment.registered`. |
| `isAnomaly` | boolean | `true` if the event is ordered after the first `DELIVERED` (R5). |

## GET /tracking/:shipmentId/anomalies

What did not fit into the normal history of a shipment.

Response body for `200`:

```json
{
  "shipmentId": "0d40c8bb-e48f-4311-9223-1a54a7e197e4",
  "afterDelivery": [
    {
      "eventId": "9a1e2b3c-4d5e-4f60-8a7b-6c5d4e3f2a1b",
      "eventType": "parcel.arrived_at_hub",
      "status": "AT_HUB",
      "occurredAt": "2026-10-29T08:15:00.000Z",
      "receivedAt": "2026-10-29T08:15:04.000Z",
      "facilityId": "DEPOT-BRNO",
      "isAnomaly": true
    }
  ],
  "conflicts": [
    {
      "eventId": "4d36957b-6c2b-47e0-b784-13a9b00c0b67",
      "streamSequence": 1042,
      "receivedAt": "2026-10-28T10:02:41.918Z",
      "differingFields": ["data.scannerId"]
    }
  ],
  "rebuilding": false
}
```

| Field | Type | Meaning |
|---|---|---|
| `afterDelivery` | `HistoryEntry[]` | History entries with `isAnomaly` `true` (R5), in R2 order. Same shape as in the history. |
| `conflicts` | array | From `tracking_conflicts`: copies that share an `eventId` with the kept copy of an event, the one with the lowest stream sequence, but differ in something other than `receivedAt` ([ADR-0005](adr/0005-quarantine-conflicting-events.md), [AC-12](acceptance-scenarios.md)). They are not part of the history or the status. |
| `conflicts[].eventId` | UUID | The shared `eventId`. |
| `conflicts[].streamSequence` | integer | Position of the conflicting copy in the stream. |
| `conflicts[].receivedAt` | ISO 8601, UTC | When the system accepted the conflicting copy (its own `receivedAt`). |
| `conflicts[].differingFields` | string[] | Fields that differ from the kept copy: envelope fields by name (`occurredAt`), payload fields as `data.<field>` (`data.scannerId`). |

How conflicts are listed:

- They are ordered by `streamSequence`.
- `receivedAt` is ignored, and times are compared as instants: `09:30:00Z` and `09:30:00.000Z`
  are equal, so they are not a conflict.
- A redelivery of the same message is listed once; each new conflicting copy sent by a producer
  is listed separately.
- A conflicting copy with a different `shipmentId` is listed under both shipments: the one of
  the kept copy and its own, each once that shipment is known.
- Which copy is kept does not depend on the processing order: if a copy with a lower stream
  sequence is processed later, it becomes the kept one and the list changes accordingly.

Both lists are empty when there is nothing to report. Quarantined messages (reasons `INVALID` and
`PROCESSING_FAILED`) are not part of this endpoint; see
[`GET /quarantine`](#get-quarantine-operational).

## Status codes

The same for all three read endpoints.

| Status | `error.code` | Meaning |
|---|---|---|
| `200` | | The shipment is known. |
| `400` | `VALIDATION_ERROR` | `shipmentId` is not a UUID. |
| `404` | `NOT_FOUND` | The shipment is not known: no `shipment.registered` has been processed for it, even if scans exist. |
| `503` | `REBUILD_IN_PROGRESS` | The shipment is not known **and** a rebuild is in progress: it may only not be replayed yet. Header `Retry-After: 5`. |
| `503` | `DEPENDENCY_UNAVAILABLE` | The database is unavailable or a statement hit its time limit ([ADR-0015](adr/0015-consumer-failure-handling.md)). Retry later. |
| `500` | `INTERNAL_ERROR` | Unexpected error. Retry later. |

The error body has the same shape as in the [Shipment API](shipment-api.md#error-body).

## GET /quarantine (operational)

Messages that Tracking could not process
([ADR-0015](adr/0015-consumer-failure-handling.md), [AC-10](acceptance-scenarios.md)), newest
first. The endpoint is for operators, not customers, and has no authentication (MVP). How to
investigate and reprocess a message is in the [RUNBOOK](../RUNBOOK.md).

Query parameters, all optional:

| Parameter | Type | Rule |
|---|---|---|
| `reason` | `INVALID` \| `PROCESSING_FAILED` | Only messages with this reason. Default: all. |
| `limit` | integer | 1–200, default `50`. |

Request: `GET /quarantine?reason=INVALID&limit=20`

Response body for `200`:

```json
{
  "messages": [
    {
      "id": 7,
      "reason": "INVALID",
      "subject": "logistics.parcel.arrived_at_hub.v1",
      "streamSequence": 1057,
      "eventId": "c1a7f0de-9b1e-4c55-8f0e-2d6b7a3e4f10",
      "shipmentId": null,
      "details": "shipmentId: Invalid UUID",
      "rawMessage": "{\"eventId\":\"c1a7f0de-9b1e-4c55-8f0e-2d6b7a3e4f10\",\"shipmentId\":\"unknown\", …}",
      "detectedAt": "2026-11-25T10:14:02.317Z"
    }
  ],
  "rebuilding": false
}
```

| Field | Type | Meaning |
|---|---|---|
| `id` | integer | ID of the quarantine row. |
| `reason` | `INVALID` \| `PROCESSING_FAILED` | `INVALID`: not JSON, or not a valid event. `PROCESSING_FAILED`: a valid event whose processing failed on the 5th or a later delivery. |
| `subject` | string | Subject the message was published to. |
| `streamSequence` | integer | Position of the message in the stream. |
| `eventId` | UUID \| `null` | `null` when not known. |
| `shipmentId` | UUID \| `null` | `null` when not known. |
| `details` | string | What was wrong with the message (`INVALID`) or the error text (`PROCESSING_FAILED`). |
| `rawMessage` | string | The message as it was received, stored as bytes and returned decoded as UTF-8 text, with invalid bytes replaced. It may not be valid JSON. |
| `detectedAt` | ISO 8601, UTC | When Tracking wrote the message to the quarantine. Processing time. |

`messages` is empty when there is nothing to report. A message that is still being retried is not
listed yet. A rebuild empties the quarantine; the replay quarantines again what still cannot be
processed ([ADR-0017](adr/0017-tracking-rebuild-by-event-replay.md)).

| Status | `error.code` | Meaning |
|---|---|---|
| `200` | | The list, also when it is empty. |
| `400` | `VALIDATION_ERROR` | Unknown `reason`, or `limit` is not an integer from 1 to 200. |
| `503` | `DEPENDENCY_UNAVAILABLE` | The database is unavailable or a statement hit its time limit. Retry later. |
| `500` | `INTERNAL_ERROR` | Unexpected error. Retry later. |

The error body is the same as for the read endpoints.

## During a rebuild

`pnpm tracking:rebuild` empties `tracking_db` and lets Tracking replay the stream
([ADR-0017](adr/0017-tracking-rebuild-by-event-replay.md), [RUNBOOK](../RUNBOOK.md#rebuilding-tracking-event-replay)).
Until Tracking has caught up with the stream:

- every `200` of the three read endpoints and of `GET /quarantine` has `"rebuilding": true`; it is
  read in the same SQL statement as the data. The data may be incomplete: a shipment can have an
  older status or a shorter history than it will have;
- an unknown shipment answers `503` `REBUILD_IN_PROGRESS` with `Retry-After: 5` instead of `404`,
  because it may only not be replayed yet;
- `GET /health/ready` is unchanged.

While the rebuild resets the database (before the replay starts), Tracking is stopped and does not
answer at all.

## GET /metrics (operational)

Operational values for operators ([ADR-0017](adr/0017-tracking-rebuild-by-event-replay.md),
assignment 15.2), no authentication (MVP). New fields may be added; none are removed.

```json
{
  "rebuilding": false,
  "consumer": { "name": "tracking", "pending": 0, "ackPending": 0, "redelivered": 0 }
}
```

| Field | Type | Meaning |
|---|---|---|
| `rebuilding` | boolean \| `null` | A rebuild has not finished. `null` when the marker cannot be read: the database is unavailable or does not answer within its time limit. |
| `consumer` | object \| `null` | The durable consumer `tracking`, asked from NATS at request time with a 1-second limit. `null` when NATS is not connected or does not answer. |
| `consumer.pending` | integer | Messages not yet delivered to Tracking (`num_pending`): the backlog. |
| `consumer.ackPending` | integer | Delivered, not yet acked (`num_ack_pending`): in progress or waiting for a retry. |
| `consumer.redelivered` | integer | Messages delivered more than once and not acked yet (`num_redelivered`). |

| Status | `error.code` | Meaning |
|---|---|---|
| `200` | | The values, also when the database or NATS does not answer: the backlog matters most during a database outage. |
| `500` | `INTERNAL_ERROR` | Unexpected error. |

Unlike the other endpoints, `GET /metrics` never answers `503`: without the database `rebuilding`
is `null`, without NATS `consumer` is `null`. A database that does not answer at all delays the
response by up to the pool's time limits (connection 5 s, statement 5 s).

The lag is per consumer, not per shipment, and is almost never 0 in normal operation, so it is not
part of the read responses.

## Health

Readiness follows [ADR-0012](adr/0012-readiness-reflects-request-path.md): the service is ready
when it can answer its HTTP requests, which need only the database. NATS is reported for
information.

| Endpoint | `200` | `503` |
|---|---|---|
| `GET /health/live` | The process is running: `{ "status": "ok" }`. | |
| `GET /health/ready` | A database query works: `{ "status": "ready", "checks": { "database": "ok", "nats": "ok" } }`. With NATS disconnected still `200`, with `"nats": "failed"`; reads work, but new events are not processed. | The database is unavailable: `"status": "not_ready"` and `"database": "failed"`. |

## Configuration

| Variable | Default | |
|---|---|---|
| `TRACKING_DATABASE_URL` | (required) | Runtime role `tracking_service` (data only). |
| `TRACKING_MIGRATIONS_DATABASE_URL` | (required for migrations) | Used only by `pnpm db:migrate`, role `tracking_owner` ([ADR-0008](adr/0008-database-access-and-migrations.md)). |
| `TRACKING_OWNER_PASSWORD`, `TRACKING_SERVICE_PASSWORD` | (required by compose) | Passwords of the two roles; they must match the URLs. Read only when [`02-tracking.sh`](../infra/postgres/init/02-tracking.sh) creates the roles; its header says how to run it on an existing volume. |
| `TRACKING_PORT` | `3003` | Service-specific, because every service loads the same `.env`. |
| `HOST` | `127.0.0.1` | Shared with the other services. |
| `NATS_URL` | `nats://localhost:4222` | Shared with the other services. |

Local start: `pnpm db:migrate` and `pnpm nats:setup`, then `pnpm dev:tracking`; or the whole system
in compose ([README](../README.md)).

At startup the service fails fast if the configuration is invalid, a migration is pending
("Run pnpm db:migrate first."), or the stream or the `tracking` consumer is missing or the
consumer's `max_deliver` or `ack_wait` differ from the declared config ("Run
`pnpm nats:setup` first."). HTTP starts before NATS: if NATS is unreachable, the service waits for
it without a limit, serves reads meanwhile and starts consuming once NATS is connected and the
stream and consumer are verified ([ADR-0016](adr/0016-compose-and-service-containers.md)).
After the migration check and before HTTP, the service takes an advisory lock in Postgres on a
connection of its own; if another instance or a rebuild holds it, the start fails with "Tracking is
already running or a rebuild is in progress". If that connection is lost, the service stops taking
messages until it has the lock again; if another process took it meanwhile, it shuts down with exit
code 1 ([ADR-0017](adr/0017-tracking-rebuild-by-event-replay.md)).
On `SIGINT` or `SIGTERM` (also while waiting for NATS) it first stops consuming and lets the
message in progress finish (a message waiting for the database is naked instead, so it is delivered again
after the restart), then closes HTTP, NATS (if NATS is unavailable, the connection is closed
without draining) and the database connections. The whole shutdown has at most 8 seconds; after
that the service logs an error and exits with code 1
([ADR-0015](adr/0015-consumer-failure-handling.md), rule 5). After a failed start, whatever was
already opened is closed under the same deadline, and the exit code is always 1.

## Log

One structured line per processed message: `service`, `eventId`, `eventType`, `shipmentId`,
`correlationId`, `streamSequence` and `result`.

| `result` | Meaning |
|---|---|
| `processed` | A new event of a known shipment; the read model was updated. |
| `waiting_for_registration` | A new event of a shipment that is not known yet; it was only stored. |
| `duplicate` | An equal copy of a stored event, or a redelivery. |
| `conflict` | A different copy of a stored event; of the two, the copy with the higher stream sequence does not count (logged as a warning). |

The failure handling of the consumer ([ADR-0015](adr/0015-consumer-failure-handling.md)) logs
these lines, each with `streamSequence`, `subject` and `deliveryCount`:

| Level | `msg` | Meaning |
|---|---|---|
| warn | `transient error, retrying the message` | The database is unavailable or a statement hit its time limit; the same message is retried in `retryInMs`. One line per failed retry. |
| info | `message processing recovered` | The message succeeded after `failures` failed retries. |
| warn | `permanent error, message naked for a later delivery` | Another error on delivery 1–4; NATS delivers the message again in `retryInMs`. |
| error | `permanent error, message quarantined` | The same on the 5th or a later delivery; the message is in the quarantine as `PROCESSING_FAILED` and acked. |
| warn | `invalid message quarantined` | Not JSON or not a valid event; in the quarantine as `INVALID` and acked. |
| info | `stopping: message not finished, naked` | Shutdown while the message waited; it is delivered again after the restart. |

Instance lock and rebuild ([ADR-0017](adr/0017-tracking-rebuild-by-event-replay.md)):

| Level | `msg` | Meaning |
|---|---|---|
| warn | `instance lock connection lost, consuming paused` | The lock's connection to Postgres ended; no messages are taken. |
| warn | `taking the instance lock again failed, will retry` | Postgres does not answer yet; retried in `retryInMs` (1 s doubling to 30 s). |
| info | `instance lock taken again, consuming resumed` | Back to normal. |
| fatal | `Tracking is already running or a rebuild is in progress` | At startup, or after the lock was lost and another process took it; the service exits with 1. |
| info | `rebuild finished: caught up with the stream` | The consumer had nothing pending, and Tracking deleted the rebuild marker. |

## Simplifications (MVP)

- Lookup by `shipmentId` only; no lookup by `trackingNumber`.
- No authentication: anyone who knows a `shipmentId` can read its tracking.
- One instance: messages are processed one at a time by a single instance
  ([ADR-0014](adr/0014-tracking-stores-every-message.md)), enforced by an advisory lock
  ([ADR-0017](adr/0017-tracking-rebuild-by-event-replay.md)).
