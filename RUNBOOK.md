# Runbook

Operational procedures for Track & Trace. The rules behind them are in
[ADR-0015](docs/adr/0015-consumer-failure-handling.md).

Status: draft. The quarantine and `GET /quarantine` exist in the Tracking, SLA Monitoring and
Notification services.

The `nats` commands need the [NATS CLI](https://github.com/nats-io/natscli); it is not part of the
compose images. SQL on `tracking_db` (or `sla_db`, `notification_db`):

```sh
docker compose exec postgres psql -U postgres -d tracking_db
docker compose exec postgres psql -U postgres -d sla_db
docker compose exec postgres psql -U postgres -d notification_db
```

## Containers

The whole system runs with `docker compose up --build -d`
([ADR-0016](docs/adr/0016-compose-and-service-containers.md)). The service containers are
`shipment-service`, `scan-ingestion-service`, `tracking-service`, `sla-monitoring-service` and
`notification-service`; `nats-setup` (its own image, from `packages/messaging`), `shipment-migrate`,
`tracking-migrate`, `sla-migrate` and `notification-migrate` (the service's image) run once and exit
with code 0.

```sh
docker compose ps -a                          # state and health of every container
docker compose logs -f tracking-service       # follow one service
docker compose logs --since 10m shipment-service
docker compose logs nats-setup shipment-migrate tracking-migrate sla-migrate notification-migrate
```

The logs are JSON lines with `service`; `docker compose logs --no-log-prefix tracking-service | jq`
makes them readable.

### Restarting a service

```sh
docker compose restart tracking-service
```

The service stops within 8 seconds (ADR-0015 rule 5) and starts again. A service also restarts by
itself when it exits (`restart: unless-stopped`), for example when Postgres is unreachable at
startup. Docker does **not** restart a container that is only `unhealthy`.

After a code change: `docker compose up --build -d`. It runs `nats-setup` and the migrations again,
which is safe: both only change what differs from the declared state.

### A setup container failed

The services wait for `nats-setup` and their migrate container to finish with code 0; if one
fails, compose does not start them. Read its log (above), fix the cause (usually NATS or Postgres
not healthy, or wrong passwords in `.env`) and run `docker compose up -d` again.

### Startup messages

| Log message | Meaning |
|---|---|
| `waiting for NATS` (info, about every 30 s, `step: "connect"`) | NATS is unreachable or JetStream does not answer yet. The service stays up and keeps trying. |
| `startup check failed, will retry` (info, about every 30 s, `step: "verify"` or `"onReady"`) | NATS is connected, but a startup check or starting the NATS work failed for a reason that may pass. `err` says what failed: for example `DatabaseUnavailableError` when Tracking's database does not answer its lost-database check, or a NATS timeout. The service stays up and keeps trying. |
| `NATS connected and verified` | The stream (and consumer) are as declared; the service starts its NATS work. |
| `startup failed` with "Run `pnpm nats:setup` first." | NATS works, but the stream or the consumer is missing or outdated. The process exits and Docker restarts it in a loop. Run `docker compose up -d nats-setup` (or `pnpm nats:setup` in development). |
| `startup failed` with "Run pnpm db:migrate first." | A migration is pending. Run `docker compose up -d shipment-migrate`, `tracking-migrate`, `sla-migrate` or `notification-migrate`. |
| `startup failed` with "Tracking's data was lost. Run pnpm tracking:rebuild" | Tracking's database is empty, but its consumer has already acked deliveries. Docker restarts it in a loop. See [Restoring or losing Tracking's database](#restoring-or-losing-trackings-database). |

## NATS outage

`docker compose stop nats` or a crash of NATS. While it lasts:

| Service | During the outage | After NATS is back |
|---|---|---|
| Shipment | Ready (`"nats": "failed"` in `checks`). Registrations are accepted; their events wait in the outbox, the relay logs a warning per failed round. | The relay publishes the waiting events in order (`outbox relay recovered`). |
| Scan Ingestion | Not ready (`503`). `POST /scans` answers `503` `DEPENDENCY_UNAVAILABLE`; scanners retry with the same `eventId`. | Ready again; scans are accepted. |
| Tracking | Ready. Reads work, but no new events are processed (`fetching messages failed, will retry`). | The consumer continues where it stopped. |
| SLA Monitoring | Ready. Reads work; no events are processed, the deadline scheduler is paused (no new incidents), and `sla.breached` events wait in its outbox. | The consumer continues; once it has caught up, the scheduler opens the incidents of the passed deadlines and the relay publishes the waiting events. |
| Notification | Ready. Reads work, but no notifications are sent. | The consumer continues where it stopped and sends the notifications of the events in between. |

Every service logs `NATS connection lost` once when the connection drops and
`NATS connection restored` once when it is back. If the service was started during the outage, it
logs `waiting for NATS` instead, at most about every 30 seconds.

Check after an outage: `docker compose ps` (all services healthy), the consumer backlog (below)
falling, and in Shipment no unpublished outbox rows:

```sh
docker compose exec postgres psql -U postgres -d shipment_db \
  -c "SELECT count(*) FROM outbox WHERE published_at IS NULL"
```

If NATS lost its data volume, run `nats-setup` again and reset `tracking_db` together with the
stream ([ADR-0014](docs/adr/0014-tracking-stores-every-message.md)).

## Checking the consumer backlog

```sh
nats consumer info LOGISTICS_EVENTS tracking
```

The consumers are `tracking`, `sla-monitoring` and `notification`.

| Line | Meaning |
|---|---|
| Unprocessed Messages | Messages for this consumer that have not been delivered yet: the backlog. Near 0 in normal operation. |
| Redelivered Messages | Messages delivered more than once and not acked yet: being retried after a failure. Not a total over time. |
| Acknowledgment Floor | Every message up to this stream sequence is acked. One message waiting for a retry holds it back, even if later messages are done. |

| What you see | Likely meaning |
|---|---|
| Unprocessed grows, floor does not move | The consumer is not taking messages. It is stopped, or it waits for the database: check `GET /health/ready` and the warnings `transient error, retrying the message` in the log. Processing continues by itself once the database is back. |
| The same, the database is fine, and the warnings say `already quarantined with another message` | The stream was reset without `tracking_db` ([ADR-0014](docs/adr/0014-tracking-stores-every-message.md)): a stream sequence is quarantined with other bytes. Writing to the quarantine is retried without a limit, so the consumer stays paused until the stream and `tracking_db` are reset together. |
| Unprocessed near 0, Redelivered above 0 | Single messages fail with permanent errors and wait for their next attempt. After about 2.5 minutes they are in the quarantine. |
| Unprocessed grows, the service restarts again and again, or the log stops at one message | One message ends the process or never finishes. It does not reach the quarantine (ADR-0015, remaining risk); find its stream sequence just above the floor and fix the cause. |
| Unprocessed falls, floor moves | The consumer is catching up. |

Without the NATS CLI, Tracking shows the same numbers for its consumer
([tracking-api.md](docs/tracking-api.md#get-metrics-operational)):

```sh
curl http://127.0.0.1:3003/metrics
# {"rebuilding":false,"consumer":{"name":"tracking","pending":0,"ackPending":0,"redelivered":0}}
```

`pending` is Unprocessed Messages, `ackPending` the messages delivered and not acked yet,
`redelivered` Redelivered Messages. `consumer` is `null` when Tracking is not connected to NATS or
NATS does not answer within 1 second. During a database outage the endpoint still answers, with
`"rebuilding": null`.

## Investigating quarantined messages

```sh
curl 'http://127.0.0.1:3003/quarantine?limit=20'
curl 'http://127.0.0.1:3003/quarantine?reason=PROCESSING_FAILED'
```

SLA Monitoring has its own: `curl 'http://127.0.0.1:3004/quarantine'`, table `quarantined_events`
in `sla_db` with the same columns. Notification has its own as well:
`curl 'http://127.0.0.1:3005/quarantine'`, table `quarantined_events` in `notification_db`.

All fields are described in [tracking-api.md](docs/tracking-api.md#get-quarantine-operational). The
same in SQL on `tracking_db`:

```sql
SELECT id, reason, subject, stream_sequence, event_id, shipment_id, details,
       encode(raw_message, 'escape') AS raw_message, detected_at
  FROM quarantined_events
 WHERE reason = 'PROCESSING_FAILED'  -- omit for all reasons
 ORDER BY detected_at DESC, id DESC
 LIMIT 50;
```

`raw_message` is `bytea`. `encode(…, 'escape')` shows every byte (a non-ASCII one as `\nnn`), where
`GET /quarantine` replaces invalid bytes.

| Reason | Meaning | First questions |
|---|---|---|
| `INVALID` | The message is not JSON or not a valid event. Retrying cannot help. | Which producer sent it (`subject`, and `producer` in the raw message)? What is wrong (`details`)? One message, or every message of this producer since a deploy? Is the message wrong, or is Tracking older than the contract? |
| `PROCESSING_FAILED` | A valid event, but processing failed on the 5th or a later delivery. Restarts during an outage count as deliveries, so there may have been fewer failures. | What is the error (`details`), and what do the logs say for this `streamSequence`? One message, or many with the same error since a deploy? Does the error say that the stream and `tracking_db` must be reset together ([ADR-0014](docs/adr/0014-tracking-stores-every-message.md))? |

A quarantined message is not in the read model. Check what the customer sees with
`GET /tracking/:shipmentId`, if the `shipmentId` is known.

## Reprocessing a quarantined message

A manual procedure. **Nothing here is automated**: there is no reprocess endpoint and no "resolved"
mark, the row stays in `quarantined_events`, and nothing checks that the message was reprocessed.

Publishing stores a new message in the stream, and every consumer of the subject receives it.
Tracking is idempotent by `eventId`, SLA Monitoring by its state per shipment (a repeated
registration or delivery changes nothing), Notification by shipment and notification type (a copy,
a redelivery or a second delivery sends nothing more, ADR-0019).

### PROCESSING_FAILED

1. Find and fix the cause, and deploy the fix. Without it the message returns to the quarantine.
2. Save the raw message, byte for byte:

   ```sh
   docker compose exec -T postgres psql -U postgres -d tracking_db -At \
     -c "SELECT encode(raw_message, 'base64') FROM quarantined_events WHERE id = <id>" \
     | base64 -d > message.json
   ```

3. Publish it unchanged to the same `subject`, with the same `eventId` and without `Nats-Msg-Id`,
   which could make the stream drop it as a duplicate:

   ```sh
   nats pub --jetstream --force-stdin <subject> < message.json
   ```

4. Check that the event is in `GET /tracking/:shipmentId/history` and that `GET /quarantine` has no
   new row for this `eventId`.
5. Note the `id` and the new stream sequence in the incident record.

### INVALID

Do not publish an invalid message unchanged; it returns to the quarantine.

1. Find out who is wrong:
   - **The producer:** fix it first, so that no more invalid messages are sent.
   - **Tracking** (older than the contract): deploy the new version, then continue as for
     `PROCESSING_FAILED`, from step 2.
2. Get the correct data from its owner (the Shipment Service or the scanner). Do not guess missing
   values.
3. Send the correct event:
   - a scan: the scanner sends it again with `POST /scans` and the same `eventId`;
   - `shipment.registered`: `POST /shipments` does not publish again
     ([ADR-0007](docs/adr/0007-idempotent-shipment-registration.md)), so publish the corrected
     message by hand, as in step 3 above.
4. Check the result as in steps 4 and 5 above.

## Rebuilding Tracking (event replay)

`pnpm tracking:rebuild` rebuilds `tracking_db` from the stream
([ADR-0017](docs/adr/0017-tracking-rebuild-by-event-replay.md)): when the database was lost (AC-05),
or to check that the read model is what a replay gives. It runs on the host and uses
`TRACKING_MIGRATIONS_DATABASE_URL` and `NATS_URL` from `.env`; Postgres and NATS must be running.

**Before you start.** The rebuild empties the quarantine. If you still need its rows, export them:

```sh
curl 'http://127.0.0.1:3003/quarantine?limit=200' > quarantine-before-rebuild.json
```

**Compose mode** (the whole system runs in compose):

```sh
pnpm tracking:rebuild                 # stops and starts tracking-service itself
pnpm tracking:rebuild --timeout 600   # a long stream
```

**Development mode** (`pnpm dev:tracking`): stop Tracking (Ctrl+C) first, then

```sh
pnpm tracking:rebuild --no-compose
```

and start `pnpm dev:tracking` again when the command prints "Start Tracking now".

What it does: stops Tracking (compose mode), takes Tracking's lock, takes a snapshot of the read
model, recreates the consumer `tracking`, empties the tables and sets the rebuild marker in one
transaction, releases the lock, starts Tracking (compose mode), waits until Tracking has caught up
with the stream, and compares. While it waits it prints the consumer's pending messages every 2 s.

| Exit code | Meaning |
|---|---|
| 0 | Done: "identical: N shipments, M history entries, K conflicts", or nothing to compare (the read model was empty, or a previous rebuild had not finished). |
| 1 | A step failed, the timeout passed, or the rebuilt read model differs (up to 10 differences are printed). |
| 2 | Refused: Tracking is still running (it holds the lock). Stop it and run the command again. |

These are the codes the CLI itself returns; through `pnpm tracking:rebuild` every failure is exit
code 1, because pnpm reports any failed nested script as 1, and the printed message tells which
case it was.

The counts of `received_messages` and of quarantine rows are printed before → after for
information; they may differ, for example when a `PROCESSING_FAILED` message is processed after a
code fix. During the replay the reads answer with `"rebuilding": true`
([tracking-api.md](docs/tracking-api.md#during-a-rebuild)).

**After a failure, run it again: a rerun is safe.** A failure before the tables are emptied leaves
the old data (in compose mode `tracking-service` stays stopped until the rerun, or
`docker compose start tracking-service`). A failure after that leaves the marker, so the rerun
knows that the read model may be incomplete and skips the comparison.

**Timeout.** The replay may still be running: check `docker compose logs tracking-service` (or the
`pnpm dev:tracking` terminal) and `GET /metrics` (`rebuilding`, `consumer.pending`). If it is
running, it finishes by itself, and `rebuilding` turns `false`; the comparison is lost, because the
snapshot was only in memory. If Tracking is not running, start it. A message naked for a later
delivery (ADR-0015 rule 3) is not counted as pending, so it can reach the quarantine shortly after
the rebuild reported "done".

## Restoring or losing Tracking's database

`tracking_db` is derived from the stream ([ADR-0014](docs/adr/0014-tracking-stores-every-message.md)),
except the quarantine. The rules:

- **Never restore or empty `tracking_db` while Tracking runs.** Stop it first
  (`docker compose stop tracking-service`, or Ctrl+C on `pnpm dev:tracking`).
- **After a lost database or any restore, run `pnpm tracking:rebuild`** (above). A backup is older
  than the consumer's position: the events in between would be missing, and nothing detects it.

Tracking refuses to start on an empty database when its consumer has already acked deliveries
([ADR-0017](docs/adr/0017-tracking-rebuild-by-event-replay.md) R8). The log shows `startup failed`
(level 60) with:

```text
Tracking's database is empty, but consumer tracking has already acked 42 deliveries: Tracking's data was lost. Run pnpm tracking:rebuild, see RUNBOOK.md, Restoring or losing Tracking's database.
```

In compose, `docker compose ps` then shows `tracking-service` restarting again and again
(`restart: unless-stopped`) until the rebuild has run; HTTP answers only for a moment after each
start. `pnpm tracking:rebuild` stops the container, rebuilds and starts it again. Not detected:
a database emptied while Tracking runs (only the next start checks, and only while it is still
empty) and a restore of an older backup (not empty).

## Shipments waiting for registration

Scans that arrive before `shipment.registered` are stored and evaluated when it arrives (AC-11).
Until then the API answers `404`. These shipments, on `tracking_db`:

```sql
SELECT shipment_id,
       count(DISTINCT event_id) AS scans,
       min(received_at)         AS first_received_at,
       max(received_at)         AS last_received_at
  FROM received_messages
 GROUP BY shipment_id
HAVING count(*) FILTER (WHERE event_type = 'shipment.registered') = 0
 ORDER BY first_received_at;
```

When to worry:

- **Not yet:** a few shipments, waiting for seconds. Also while Tracking is catching up (see
  [Checking the consumer backlog](#checking-the-consumer-backlog)).
- **Worry:** a shipment still waits after several minutes without a backlog, or the list keeps
  growing.

Where to look, in this order:

1. `GET /shipments/:shipmentId` in the Shipment Service. `404`: the shipment was never registered;
   the scan probably has a wrong `shipmentId`.
2. It exists: is the event still in the outbox? In `shipment_db`:

   ```sql
   SELECT event_id, created_at
     FROM outbox
    WHERE published_at IS NULL AND payload->>'shipmentId' = '<shipmentId>';
   ```

   A row means that the relay has not published it; check NATS and the log of the relay.
3. It was published: look for it in `GET /quarantine`.

## SLA incidents

SLA Monitoring ([ADR-0018](docs/adr/0018-sla-monitoring.md), [sla-api.md](docs/sla-api.md)) opens at
most one incident per shipment and publishes one `sla.breached` for it.

```sh
curl http://127.0.0.1:3004/sla/<shipmentId>
curl http://127.0.0.1:3004/metrics
# {"consumer":{"name":"sla-monitoring","pending":0,"ackPending":0,"redelivered":0},"incidents":{"open":1,"resolved":0}}
```

Open incidents, oldest first, and whether their event is published, on `sla_db`:

```sql
SELECT i.shipment_id, i.reason, i.effective_deadline, i.delivered_at, i.detected_at,
       o.published_at
  FROM sla_incidents i
  LEFT JOIN outbox o ON o.payload->'data'->>'incidentId' = i.incident_id::text
 WHERE i.status = 'OPEN'
 ORDER BY i.detected_at;
```

| What you see | Meaning |
|---|---|
| `BREACHED`, `NOT_DELIVERED_IN_TIME` | No delivery was known when the scheduler checked after the deadline. Check Tracking (`GET /tracking/:id/history`) and the courier. |
| `BREACHED`, `DELIVERED_LATE` | The earliest delivery is after the effective deadline. |
| `RESOLVED`, `DELIVERED_ON_TIME_LATE_DATA` | A delivery that happened on time was reported after the breach (an offline scanner, or a backlog). The `sla.breached` was already published; no event announces the resolution. |
| `PENDING` past the deadline | Normal until the next round (`SLA_CHECK_INTERVAL`, compose 10 s). Longer: the scheduler is paused (below). |
| An incident whose outbox row has `published_at` null | NATS is down or the relay fails: see the warnings `outbox relay round failed, will retry`. The event is published once NATS is back; a row is never lost. |

Incidents are never deleted or edited by hand: a wrong incident is resolved only by a delivery.

### The paused scheduler

The deadline scheduler opens `NOT_DELIVERED_IN_TIME` incidents only while the consumer
`sla-monitoring` has caught up with the stream and NATS is connected, so that a delivery still
waiting in the stream is never reported as missing. While it is paused, every round logs
`deadline check skipped: consumer not caught up` at **debug** (not shown at the default level).

Signs: `GET /metrics` shows `consumer.pending` above 0 or `consumer` `null`, and shipments stay
`PENDING` past their deadline. Causes, in order:

1. **A backlog**: after a restart, an outage or the first start (the consumer reads the whole stream).
   Wait; the scheduler continues by itself once `pending` is 0.
2. **NATS is down or unreachable**: see [NATS outage](#nats-outage).
3. **The database is down**: messages wait for it (`transient error, retrying the message`), and rounds
   log `deadline check failed, will retry`.

Nothing needs to be done after it ends: the first round opens the incidents of every passed deadline,
at most 100 per round.

### Changing the grace period

`SLA_GRACE_PERIOD` applies to shipments registered after the change; stored deadlines do not change.

## Notifications

Notification ([ADR-0019](docs/adr/0019-notification-service.md),
[notification-api.md](docs/notification-api.md)) sends, simulated, at most one notification per
shipment and type (`DELIVERED`, `SLA_BREACHED`). "Sent" means: the row is `SENT` and the service
logged `notification sent` after the commit.

```sh
curl http://127.0.0.1:3005/notifications/<shipmentId>
curl http://127.0.0.1:3005/metrics
# {"consumer":{"name":"notification","pending":0,"ackPending":0,"redelivered":0},"notifications":{"sent":11,"pendingRecipient":0}}
docker compose logs --no-log-prefix notification-service | jq 'select(.msg == "notification sent")'
```

| What you see | Meaning |
|---|---|
| `404` for a shipment | Notification has processed no event of it: check `consumer.pending` (a backlog), the `shipmentId`, and `GET /quarantine`. |
| `200` with `"notifications": []` | The shipment is known (usually registered), but not delivered and not breached yet. |
| A notification `PENDING_RECIPIENT` | Its delivery or breach was processed before the registration. It is sent when the registration arrives. |
| `SENT` in the database but no `notification sent` line | The process ended between the commit and the log line (ADR-0019). The notification is not sent again. |

Sent notifications are never deleted or changed, also when an SLA incident is resolved later (no
correction is sent).

### Pending recipients

`pendingRecipient` in `GET /metrics` above 0 for a few seconds is normal (a registration that is
still on its way, or a backlog). Pending for minutes without a backlog means that the registration
never reached Notification. The waiting notifications, on `notification_db`:

```sql
SELECT shipment_id, type, source_event_id, created_at
  FROM notifications
 WHERE status = 'PENDING_RECIPIENT'
 ORDER BY created_at;
```

Then check, in this order: `GET /shipments/:shipmentId` in Shipment (`404`: never registered, the
scan or breach has a wrong `shipmentId`); Shipment's unpublished outbox rows (see
[Shipments waiting for registration](#shipments-waiting-for-registration)); `GET /quarantine` of
Notification for the `shipment.registered`. The notification is sent by itself once the registration
is processed; nothing needs to be done in `notification_db`.

### The first start

The consumer `notification` reads the whole stream, so the first start of Notification sends a
notification for every delivery and breach already in it (ADR-0019 N3). On a stream with history,
expect many `notification sent` lines and a falling `consumer.pending`.

### Demo step 8: a replay sends nothing twice

`pnpm tracking:rebuild` recreates only the consumer `tracking` and publishes nothing, so
Notification receives no message again:

```sh
curl -s http://127.0.0.1:3005/metrics | jq .notifications.sent   # note the number
pnpm tracking:rebuild
curl -s http://127.0.0.1:3005/metrics | jq .notifications.sent   # the same number
```

## To be added in later lessons

The rest of the runbook: further procedures required by the assignment.
