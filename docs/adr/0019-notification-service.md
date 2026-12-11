# ADR-0019: Notification Service

Status: Accepted (recorded 2026-12-11)

Answers the open consequence of [ADR-0002](0002-notification-keeps-recipient-from-registration.md)
(amendment 2026-12-11). Implemented in lesson 5.2.

## Context

Assignment 4.5, 9.1 and 10, the notification parts of AC-02 and AC-08
([acceptance-scenarios.md](../acceptance-scenarios.md)): the recipient is told when a parcel is
delivered and when its delivery deadline is missed, once, whatever the broker does. Notification
consumes `shipment.registered`, `parcel.delivered` and `sla.breached` (consumer `notification`,
`DeliverPolicy All`). Sending is simulated.

What makes it harder than it looks:

- at-least-once delivery, duplicate scans (no `Nats-Msg-Id`, [ADR-0010](0010-scan-ingestion-publishing.md))
  and several delivery scans per parcel: "once" cannot mean "once per message" or "once per event";
- the recipient comes only from the registration ([ADR-0002](0002-notification-keeps-recipient-from-registration.md)),
  which can arrive after the delivery or the breach;
- a notification is an action outside the database: it cannot be rolled back.

## Decision

The service is `apps/notification-service`, port `NOTIFICATION_PORT` (3005), database
`notification_db` with roles `notification_owner` (migrations) and `notification_service` (data
only), as in [ADR-0008](0008-database-access-and-migrations.md). Config, logs, startup without NATS,
health, failure handling, quarantine and shutdown follow SLA Monitoring and Tracking
([ADR-0012](0012-readiness-reflects-request-path.md), [ADR-0015](0015-consumer-failure-handling.md),
[ADR-0016](0016-compose-and-service-containers.md)).

### Storage

- `notification_shipments`: one row per shipment, created by whichever message about it is processed
  first; `recipient_id` and `tracking_number` are null until the registration is processed, and the
  first stored values never change.
- `notifications`: `type` `DELIVERED` | `SLA_BREACHED`, `status` `PENDING_RECIPIENT` | `SENT`,
  `recipient_id`, `tracking_number`, `message` and `sent_at` (null while pending, set together),
  `source_event_id`, `effective_deadline` (`SLA_BREACHED` only, so that a pending notification's
  message can be written later), `created_at`. `UNIQUE (shipment_id, type)`.
- `quarantined_events` as in the other services.

### N1 At most one notification per shipment and type

`parcel.delivered` → `DELIVERED`, `sla.breached` → `SLA_BREACHED`, inserted with
`ON CONFLICT (shipment_id, type) DO NOTHING`. A redelivery, a duplicate copy, a second delivery
event with another `eventId` or a second incident creates no second notification (logged at debug).
`source_event_id` keeps the event that created it.

### N2 Waiting for the recipient

A notification whose shipment is not registered yet is stored as `PENDING_RECIPIENT`. The
registration stores the recipient (a repeated registration changes nothing) and turns every pending
notification of the shipment into `SENT`, with the recipient, the tracking number, the message and
`sent_at` = the time the registration was processed.

### Processing and the row lock per shipment

One transaction per message, acked after the commit (ADR-0015). Every message first upserts its
shipment's row with `INSERT … ON CONFLICT (shipment_id) DO UPDATE … RETURNING`. The update locks the
row until the commit, so two messages about one shipment never interleave, also in two instances. A
registration and a delivery processed at the same time are therefore ordered: either the
registration finds the delivery's pending notification and sends it, or the delivery finds the
stored recipient and sends at once. A notification can never wait for a recipient that is already
stored. The lock is per shipment: other shipments are processed in parallel.

### "Sending"

A notification is sent when its row is `SENT` and the service has written one log line
`notification sent` (`notificationId`, `shipmentId`, `type`, `recipientId`, `sourceEventId`), **after
the commit**:

- a crash between the commit and the log line loses the line; the row stays `SENT`;
- a crash between the log line and the ack cannot send twice: the redelivery's insert conflicts (N1)
  and nothing is pending, so nothing is logged again;
- a failed commit logs nothing; the retry logs once.

Messages are English, one sentence: `Parcel PF-1234567890 was delivered.` and
`Parcel PF-1234567890 missed its delivery deadline of 2026-10-29T16:15:00.000Z.` (the
`effectiveDeadline` of the `sla.breached`).

### No outbox

Notification publishes nothing, so there is no second system to keep consistent with the database:
the log line is written by the same process after its own commit. A real e-mail or SMS sender would
bring the two-system problem back (the database says `SENT`, the provider never got it, or the other
way round). It would need an outbox-like sender: rows written in the transaction and delivered by a
worker that retries, with an idempotency key such as `notification_id` that the provider uses to drop
a second request.

### No instance lock

The row lock per shipment and `UNIQUE (shipment_id, type)` make every write safe with two instances,
as in SLA Monitoring ([ADR-0018](0018-sla-monitoring.md)). Nothing needs a single instance.

### No correction notification

A resolved SLA incident produces no event ([ADR-0018](0018-sla-monitoring.md) S3), so the recipient
gets no correction. Sent notifications are never deleted or changed (assignment 9.1).

### N3 The whole history

The consumer keeps `DeliverPolicy All`: the first start processes the whole stream and sends a
notification for every delivery and breach in it. Here this is a simulation, so it is acceptable;
a real service would skip notifications about old events (for example older than a day, or before
its go-live) and record them as skipped.

### N4 Reading

`GET /notifications/:shipmentId` answers `404` when the service knows nothing about the shipment (no
`notification_shipments` row), otherwise `200` with its notifications in one SQL statement, oldest
first, also an empty list when the shipment is known but has none yet.

## Rejected alternatives

- **One notification per source event** (`UNIQUE (source_event_id)`): a duplicate copy would be
  caught, but a second delivery scan or a second incident has a new `eventId` and would notify the
  recipient again (AC-02).
- **Quarantining, or sending without a recipient**, when the registration has not arrived: a
  quarantined message is a manual task for an ordinary situation (AC-11), and a notification without
  a recipient cannot be delivered. Waiting for the registration handles it automatically.
- **Reading new messages only (`DeliverPolicy New`)**: deliveries and breaches before the first
  start would never be notified, and a recreated consumer would lose its position.
- **`200` with an empty list for an unknown shipment**: an empty list cannot tell a mistyped
  `shipmentId` from a shipment without notifications.
- **An instance lock** (as in Tracking, [ADR-0017](0017-tracking-rebuild-by-event-replay.md)): it
  would only be needed if the writes were not safe in parallel; the row lock makes them safe and
  keeps a second instance useful.

## Consequences

- Positive: exactly one notification per shipment and type, also after redeliveries, duplicate
  scans, restarts, a crash between the write and the ack, and with two instances (AC-02, AC-08).
- Positive: a delivery or breach before the registration is notified automatically once it arrives.
- Positive: a Tracking rebuild ([ADR-0017](0017-tracking-rebuild-by-event-replay.md)) recreates only
  the consumer `tracking`; it publishes nothing, so Notification receives nothing again.
- Negative: a crash right after the commit loses the log line of a notification that is stored as
  `SENT`.
- Negative: the first start sends notifications for the whole history.
- Negative: a breach that is resolved later stays notified, without a correction.
- Negative: a shipment that is never registered keeps its notifications `PENDING_RECIPIENT` for ever;
  nothing reports them except `GET /metrics` (`pendingRecipient`) and SQL.
- Neutral: like SLA Monitoring, an emptied `notification_db` is not detected at startup; the consumer
  continues from its position, so the history is not read again.
