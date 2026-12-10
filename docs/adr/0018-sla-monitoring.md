# ADR-0018: SLA Monitoring Service

Status: Accepted (recorded 2026-12-10)

Amends [ADR-0013](0013-shared-infrastructure-packages.md) (amendment 2026-12-10: `@tt/outbox`).
Implemented in lesson 5.1.

## Context

Assignment 4.4, 9 and 10, AC-08 and AC-09 ([acceptance-scenarios.md](../acceptance-scenarios.md)):
SLA Monitoring must find shipments that were not delivered by their deadline and publish
`sla.breached` once per shipment, and never for a shipment delivered on time. It consumes
`shipment.registered` and `parcel.delivered` (consumer `sla-monitoring`).

What makes it harder than Tracking:

- "not delivered" is the absence of an event, so a scheduler must look at the deadlines, and
  time must be testable without waiting (assignment 9.2);
- deliveries can arrive late: a scanner was offline, or the consumer is behind the stream. A
  deadline check must not report a delivery as missing while it still waits in the stream;
- it is a producer with a database, so it needs a transactional outbox like Shipment
  ([ADR-0009](0009-transactional-outbox.md)).

## Decision

The service is `apps/sla-monitoring-service`, port `SLA_MONITORING_PORT` (3004), database `sla_db`
with roles `sla_owner` (migrations) and `sla_service` (data only), as in
[ADR-0008](0008-database-access-and-migrations.md). Config, logs, startup without NATS, health,
failure handling, quarantine and shutdown follow Tracking
([ADR-0012](0012-readiness-reflects-request-path.md), [ADR-0015](0015-consumer-failure-handling.md),
[ADR-0016](0016-compose-and-service-containers.md)).

### S1 Storage: state per shipment, no message log

- `sla_shipments`: one row per shipment. `expected_delivery_at` and `effective_deadline` (null until
  the registration is processed); `delivered_at`, the **earliest** `occurredAt` of a
  `parcel.delivered` (R4), and `delivered_event_id`, the eventId of that delivery, changed together.
- `sla_incidents`: at most one per shipment (`shipment_id UNIQUE`, also with two writers at once).
  `reason` `NOT_DELIVERED_IN_TIME` | `DELIVERED_LATE`, the deadline values, `delivered_at`,
  `detected_at`, `status` `OPEN` | `RESOLVED`, `resolved_at`, `resolution`
  (`DELIVERED_ON_TIME_LATE_DATA`). An incident is never deleted.
- `quarantined_events` as in Tracking; `outbox` as in Shipment.

Every message is idempotent without a log: a repeated registration changes nothing, a later or equal
delivery changes nothing. Copy conflicts (same eventId, different content) are not detected here;
Tracking detects them ([ADR-0014](0014-tracking-stores-every-message.md)).

### Stored deadlines

`effective_deadline = expectedDeliveryAt + SLA_GRACE_PERIOD`, computed when the registration is
processed and stored. A later change of `SLA_GRACE_PERIOD` does not change stored deadlines, so a
redeploy cannot turn a met SLA into a breach or the other way round.

### Processing

One transaction per message; the message is acked after the commit (ADR-0015). The registration or
the delivery is stored (a delivery before the registration too, like AC-11), the shipment's row is
locked, and one pure function, `evaluateSla`, decides:

| State | Decision |
|---|---|
| not registered | nothing (a known delivery waits for the registration) |
| no incident, delivered on or before the deadline | nothing (`MET`, AC-09) |
| no incident, delivered after the deadline | incident `DELIVERED_LATE` + outbox row `sla.breached`, same transaction |
| no incident, no delivery, deadline passed | **only the scheduler**: incident `NOT_DELIVERED_IN_TIME` + outbox row |
| incident, delivery known | store `delivered_at` on the incident; an `OPEN` incident delivered on time becomes `RESOLVED` (late data). Never a second incident or event; a `RESOLVED` incident is never reopened |

A delivery's time is its `occurredAt`, never `receivedAt`.

### S2 The scheduler and its gate

A deadline scheduler runs inside the service (rule 2: no extra service), every `SLA_CHECK_INTERVAL`
(default `PT10S`), **only while the consumer has caught up with the stream**:

- caught up is set by `consumeEvents`' `onIdle` (nothing pending);
- it is cleared when a message is delivered with a pending count above 0, and when the NATS
  connection reports a disconnect; after a reconnect only the next `onIdle` sets it again;
- it is false at startup until the first `onIdle`.

While not caught up, a round is skipped and logged at debug. A round takes at most 100 registered
shipments past their deadline without a delivery and without an incident, and handles each in its
own transaction: lock the row, evaluate again with the round's time, insert the incident with
`ON CONFLICT (shipment_id) DO NOTHING` and the outbox row only if it was inserted. Time comes from
an injected clock; the scheduler exposes `runOnce()`, so tests never wait for real time.

### S3 No event on resolution

Resolving an incident publishes nothing. `sla.breached` is the only SLA event; `GET /sla/:id` shows
the resolution.

### S4 Shared outbox `@tt/outbox`

Shipment's outbox insert and relay move to `@tt/outbox` as a technique only (ADR-0013 amendment
2026-12-10). Each service keeps its own `outbox` migration and decides when to write a row.
Publishing keeps `msgID = eventId`, so a row published twice is stored once by JetStream.

`sla.breached`: payload as in `@tt/contracts`; new `eventId`; `occurredAt` = `receivedAt` = the
detection time; `correlationId` = `shipmentId`; `producer` `sla-monitoring`; `causationId` = the
delivery's eventId (`delivered_event_id`) for `DELIVERED_LATE`, also when the incident is opened while
processing a later registration, and `null` for `NOT_DELIVERED_IN_TIME`, whose cause is time, not an
event.

### No instance lock

Every write is safe with two instances: the row lock per shipment, the unique incident per
shipment, the earliest delivery time, and the outbox relay's `FOR UPDATE SKIP LOCKED`. Unlike
Tracking ([ADR-0017](0017-tracking-rebuild-by-event-replay.md)), nothing needs a single instance.

### S5 Simulator

`tools/scan-simulator` gets the scenarios `sla-breach` (registered due now, never delivered:
`BREACHED`, `NOT_DELIVERED_IN_TIME`) and `sla-resolved` (wait for `BREACHED`, then a delivery 5 s
before the effective deadline: `RESOLVED`). `pnpm demo` checks the SLA of every shipment. Compose
sets `SLA_GRACE_PERIOD=PT10S` for the demo; the default is `PT15M`.

### S6 The whole history

The consumer `sla-monitoring` keeps `DeliverPolicy All`: the first start processes the whole stream.
The gate (S2) keeps the scheduler from reporting the passed deadlines of that history while their
deliveries are still being read.

## Rejected alternatives

- **A per-message log (inbox) as in Tracking**: SLA needs only the earliest delivery and the
  deadline; every message is idempotent on that state. A log would add storage and a second source
  of truth without a decision that needs it.
- **Checking deadlines regardless of the backlog**: after a restart, an outage or on the first start,
  every shipment whose delivery still waits in the stream would get a false `NOT_DELIVERED_IN_TIME`
  and a published `sla.breached`.
- **An `sla.resolved` event**: no consumer needs it now (Notification reacts to breaches); a new
  event type is a new contract. The resolution is visible in `GET /sla/:id`.
- **A copied outbox in SLA**: two copies of the same delicate code drift apart; `@tt/outbox` is
  tested once and used by both producers.
- **A time-shift endpoint for tests and the demo**: an endpoint that changes "now" in a running
  service is dangerous outside tests. Tests inject a clock; the demo uses a short grace period and a
  deadline of "now".
- **Processing new messages only (`DeliverPolicy New`)**: shipments registered before the first start
  would never be monitored, and a recreated consumer would lose its history.

## Consequences

- Positive: exactly one incident and one `sla.breached` per shipment, also after redeliveries,
  restarts, a crash between the write and the ack, or between the write and the publish (AC-08).
- Positive: no false incident from late reading: a delivery in the backlog is processed before the
  deadline check runs (AC-09).
- Positive: the SLA logic is one pure function, tested without a database or a clock.
- Negative: `PENDING` can be shown past the deadline until the next round (at most about
  `SLA_CHECK_INTERVAL`).
- Negative: no incidents are opened while the consumer is behind or NATS is down. A long backlog
  delays every breach.
- Negative: a late-reported on-time delivery resolves the incident, but its `sla.breached` was already
  published; consumers must accept that a breach can be resolved later (visible only in
  `GET /sla/:id`).
- Negative: copy conflicts are not detected in SLA.
- Neutral: an emptied `sla_db` is not detected at startup (unlike Tracking, ADR-0017 R8); replaying
  needs a recreated consumer.
