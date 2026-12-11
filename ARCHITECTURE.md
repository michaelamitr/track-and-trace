# Architecture

## Overview

Track-and-trace consists of five services that communicate only through events
on NATS JetStream (stream `LOGISTICS_EVENTS`, subjects `logistics.>`). Each
service that needs persistence owns its own PostgreSQL database (database per
service); Scan Ingestion has none
([ADR-0010](docs/adr/0010-scan-ingestion-publishing.md)). There are no
synchronous calls between services.

Status: draft.

## Diagram

```mermaid
flowchart TB
  ESHOP["E-shop / customer"]
  SCAN["Scanners in depots"]
  SH["Shipment service<br/>registers shipments"]
  SI["Scan ingestion<br/>accepts scans"]
  SHDB[("shipment_db<br/>shipments, outbox")]
  NATS{{"NATS JetStream<br/>stream LOGISTICS_EVENTS"}}
  TR["Tracking service<br/>status and history"]
  SLA["SLA monitoring<br/>watches deadlines"]
  NO["Notification<br/>simulated messages"]
  TRDB[("tracking_db<br/>received messages (inbox), read model, quarantine")]
  SLADB[("sla_db<br/>deadlines, incidents, outbox, quarantine")]
  NODB[("notification_db<br/>recipients, notifications, quarantine")]

  ESHOP -- "POST /shipments" --> SH
  SCAN -- "POST /scans" --> SI
  SH --- SHDB
  SH -- "shipment.registered" --> NATS
  SI -- "parcel.* (4 scan types)" --> NATS
  NATS -- "registered + parcel.*" --> TR
  NATS -- "registered + delivered" --> SLA
  NATS -- "registered + delivered<br/>+ sla.breached" --> NO
  SLA -- "sla.breached" --> NATS
  TR --- TRDB
  SLA --- SLADB
  NO --- NODB
  ESHOP -. "GET /tracking/:id" .-> TR

  classDef svc stroke:#7F77DD,stroke-width:3px
  classDef nats stroke:#1D9E75,stroke-width:3px
  classDef db stroke:#BA7517,stroke-width:2px
  classDef ext stroke:#888780,stroke-width:1px,stroke-dasharray:5 4
  class SH,SI,TR,SLA,NO svc
  class NATS nats
  class SHDB,TRDB,SLADB,NODB db
  class ESHOP,SCAN ext
```

How to read it: arrows into NATS are publishing, arrows out of NATS go to
consumers, and lines to databases have no arrow because each service uses only
its own database.

## Services

All five services are implemented:

- the Shipment service, implemented in [apps/shipment-service](apps/shipment-service/src):
  `POST /shipments`, `GET /shipments/:shipmentId`, health endpoints, and publishing through a
  transactional outbox ([ADR-0009](docs/adr/0009-transactional-outbox.md));
- the Scan ingestion service, implemented in [apps/scan-ingestion-service](apps/scan-ingestion-service/src):
  `POST /scans` and health endpoints ([docs/scan-ingestion-api.md](docs/scan-ingestion-api.md));
  no database and no outbox, it answers
  `202` only after the JetStream ack and publishes without `Nats-Msg-Id`
  ([ADR-0010](docs/adr/0010-scan-ingestion-publishing.md));
- the Tracking service, implemented in [apps/tracking-service](apps/tracking-service/src): event
  processing (read model, including conflicting copies), `GET /tracking/:shipmentId`, its
  `/history` and `/anomalies`, and health endpoints
  ([docs/tracking-api.md](docs/tracking-api.md)). Each read selects from the read model in a
  single SQL statement. Its database `tracking_db` (roles `tracking_owner` and
  `tracking_service`, as in ADR-0008) holds only data derived from the stream, except for the
  quarantine ([ADR-0014](docs/adr/0014-tracking-stores-every-message.md));
- the SLA monitoring service, implemented in [apps/sla-monitoring-service](apps/sla-monitoring-service/src):
  stores the deadline and the earliest delivery per shipment, opens at most one incident per
  shipment and publishes `sla.breached` through `@tt/outbox`; a deadline scheduler inside the
  service runs only while its consumer has caught up with the stream; `GET /sla/:shipmentId`,
  `GET /quarantine`, `GET /metrics` and health endpoints ([docs/sla-api.md](docs/sla-api.md),
  [ADR-0018](docs/adr/0018-sla-monitoring.md)). Database `sla_db` (roles `sla_owner` and
  `sla_service`);
- the Notification service, implemented in [apps/notification-service](apps/notification-service/src):
  stores the recipient from the registration, sends (simulated) at most one notification per
  shipment and type, keeps one `PENDING_RECIPIENT` until the registration arrives, and serializes
  the messages of a shipment with a row lock; `GET /notifications/:shipmentId`, `GET /quarantine`,
  `GET /metrics` and health endpoints ([docs/notification-api.md](docs/notification-api.md),
  [ADR-0019](docs/adr/0019-notification-service.md)). Database `notification_db` (roles
  `notification_owner` and `notification_service`); no outbox, it publishes nothing.

| Service        | Input                              | Owns (database)                    | Publishes                 |
| -------------- | ---------------------------------- | ---------------------------------- | ------------------------- |
| Shipment (implemented) | `POST /shipments`          | shipments, outbox                  | `shipment.registered`     |
| Scan ingestion (implemented) | `POST /scans`        | no database                        | the four `parcel.*` events |
| Tracking (implemented) | NATS, `GET /tracking/...`  | received messages (also the inbox), read model, quarantine | nothing      |
| SLA monitoring (implemented) | NATS + its own deadline scheduler | deadlines and deliveries per shipment, incidents, outbox, quarantine | `sla.breached` |
| Notification (implemented) | NATS, `GET /notifications/...` | recipients per shipment, notifications, quarantine | nothing |

## Shared packages

| Package | Purpose | Rule |
|---|---|---|
| [`@tt/contracts`](packages/contracts/src) | event subjects, Zod schemas and their types | no business logic ([ADR-0001](docs/adr/0001-monorepo-with-shared-contracts.md)) |
| [`@tt/messaging`](packages/messaging/src) | stream and consumer configuration, publishing and consuming | services talk to NATS only through it and the official `@nats-io/*` clients ([ADR-0006](docs/adr/0006-shared-messaging-package.md)) |
| [`@tt/db`](packages/db/src) | connection pool, transactions, "database unavailable" errors, running and verifying migrations | infrastructure only ([ADR-0013](docs/adr/0013-shared-infrastructure-packages.md)) |
| [`@tt/http`](packages/http/src) | Fastify app, error body and error handler, health routes ([ADR-0012](docs/adr/0012-readiness-reflects-request-path.md)) | infrastructure only ([ADR-0013](docs/adr/0013-shared-infrastructure-packages.md)) |
| [`@tt/lifecycle`](packages/lifecycle/src) | running a service's stop steps within the 8-second deadline: shutdown and cleanup after a failed start ([ADR-0015](docs/adr/0015-consumer-failure-handling.md)) | infrastructure only; the steps and their order stay in each service ([ADR-0013](docs/adr/0013-shared-infrastructure-packages.md)) |
| [`@tt/outbox`](packages/outbox/src) | the transactional outbox as a technique: writing an event in the caller's transaction and the relay ([ADR-0009](docs/adr/0009-transactional-outbox.md)); used by Shipment and SLA monitoring | technique only; each service creates its own `outbox` table and decides what to write ([ADR-0013](docs/adr/0013-shared-infrastructure-packages.md), amendment 2026-12-10) |

`@tt/db`, `@tt/http`, `@tt/lifecycle` and `@tt/outbox` contain no tables, no queries on data, no business logic and no domain
types; `@tt/outbox` reads and writes the calling service's own `outbox` table, like `@tt/db` its `pgmigrations`. Every service keeps its own database, migration files, roles, errors and config.
`@tt/messaging/testing` and `@tt/db/testing` start NATS and Postgres in containers for tests;
`@tt/lifecycle/testing` starts a service's `main.ts` as a child process and always ends it.
`pnpm test:integration` runs the packages one at a time, to keep the load on Docker low.

## Durable consumers

[packages/messaging/src/consumers.ts](packages/messaging/src/consumers.ts)

| Consumer         | Filter subjects                                                                                     |
| ---------------- | --------------------------------------------------------------------------------------------------- |
| `tracking`       | `logistics.shipment.registered.v1`, `logistics.parcel.>`                                            |
| `sla-monitoring` | `logistics.shipment.registered.v1`, `logistics.parcel.delivered.v1`                                 |
| `notification`   | `logistics.shipment.registered.v1`, `logistics.parcel.delivered.v1`, `logistics.sla.breached.v1`    |

Which events each consumer receives follows [EVENTS.md](EVENTS.md).

`pnpm tracking:rebuild` deletes the consumer `tracking` and creates it again with the same config,
so Tracking replays the whole stream with its normal processing code; there is never a second
consumer ([ADR-0017](docs/adr/0017-tracking-rebuild-by-event-replay.md)).

## Processing guarantees

- At-least-once delivery; consumers are idempotent. Notification keeps no message log either: at
  most one notification per shipment and type (`UNIQUE`), so a copy, a redelivery or a second
  delivery scan changes nothing ([ADR-0019](docs/adr/0019-notification-service.md)).
  SLA monitoring keeps no message log: every message is idempotent on its state per shipment (a
  repeated registration changes nothing, only an earlier delivery counts,
  [ADR-0018](docs/adr/0018-sla-monitoring.md)). In Tracking the `received_messages` table is the inbox: it
  stores every processed message once, by stream sequence (a message that cannot be processed is
  quarantined, [ADR-0015](docs/adr/0015-consumer-failure-handling.md)), and the copies of an
  event are resolved when the read model is computed
  ([ADR-0014](docs/adr/0014-tracking-stores-every-message.md)).
- The stream and `tracking_db` must always be reset together, because stream sequences restart
  with a new stream (ADR-0014).
- A consumer ACKs a message only after its database transaction commits. Implemented in Tracking,
  SLA monitoring and Notification.
- A producer with a database writes its events to an outbox in the same transaction as its
  data; a relay inside the service publishes them (ADR-0009). Implemented in Shipment and SLA
  monitoring, both with `@tt/outbox`.
- Scan ingestion has no database: it publishes inside the request and answers `202` only after
  the JetStream ack; on `503` the scanner retries with the same `eventId` (ADR-0010).
- `Nats-Msg-Id` = `eventId` is a per-producer choice: Shipment uses it, Scan ingestion does not,
  so duplicate and conflicting scans reach the consumers (ADR-0010).
- `correlationId` = `shipmentId` for every event (see [EVENTS.md](EVENTS.md)).
- The stream and durable consumers are created by `pnpm nats:setup` (in compose: `nats-setup`)
  before services start; services only verify them. A missing or outdated setup ends the service;
  an unreachable NATS does not: the service waits for it
  ([ADR-0016](docs/adr/0016-compose-and-service-containers.md)).
- Business order comes from `occurredAt`, not arrival order – see
  [docs/tracking-projection.md](docs/tracking-projection.md).
- Services read only their own database; HTTP GET endpoints never read from
  NATS or another service.

## CQRS, Event Sourcing and Event Replay

Assignment 8.4.

- **CQRS** (Command Query Responsibility Segregation): writes and reads use separate models.
  **Used.** Commands go to Shipment (`POST /shipments`) and Scan Ingestion (`POST /scans`); the
  queries of a shipment's status and history are answered by Tracking from its own read model,
  which is built from events. The read side is eventually consistent with the write side.
- **Event Sourcing**: the events are the source of truth of an entity, and its state is computed
  from them. **Not used.** The source of truth of a shipment is the `shipments` table of the
  Shipment Service; its events are published from the outbox *after* the data is written
  ([ADR-0009](docs/adr/0009-transactional-outbox.md)), and the stream is not read back to rebuild
  Shipment.
- **Event Replay**: processing the stored events again to rebuild a derived state. **Used for
  Tracking.** Everything in `tracking_db` is derived from the stream
  ([ADR-0014](docs/adr/0014-tracking-stores-every-message.md)), the stream keeps every event, and
  the projection gives the same result in any order, so `pnpm tracking:rebuild` can empty the
  database and replay the stream into an identical read model (AC-05,
  [ADR-0017](docs/adr/0017-tracking-rebuild-by-event-replay.md)). A Postgres advisory lock makes
  sure that the rebuild and a running Tracking, or two instances, never work at the same time.

## Failure strategy

The rules are the same for every consumer and are decided in
[ADR-0015](docs/adr/0015-consumer-failure-handling.md).

| Failure | What the consumer does |
|---|---|
| Transient error: the database is unavailable, or a query hit its time limit | Retries the same message inside the service with backoff (1 s, 2 s, 4 s … at most 30 s), without a limit. No delivery attempts are used up. Consumption pauses; the messages wait in the stream. |
| Permanent error: every other error | `nak` with a growing delay (1 s, 5 s, 30 s, 2 min) and continues with the next message. On the 5th or a later delivery the message is quarantined as `PROCESSING_FAILED` and acked. `max_deliver` is unlimited: NATS never gives up on a message. |
| Invalid message: not JSON, or fails `LogisticsEventSchema` | Quarantined as `INVALID` and acked (AC-10). |

- Each service passes its own classification of errors to `@tt/messaging`, which does not know the
  database (ADR-0013).
- The raw message is quarantined as bytes. Any failure to write to the quarantine is a transient
  error, so a message is never acked without a record.
- A message ends either processed or in the quarantine, never silently dropped.
- The quarantine of Tracking is `quarantined_events`. Operators list it with
  [`GET /quarantine`](docs/tracking-api.md#get-quarantine-operational); reprocessing is a manual
  procedure ([RUNBOOK.md](RUNBOOK.md)). SLA monitoring has its own `quarantined_events` and
  [`GET /quarantine`](docs/sla-api.md#get-quarantine-operational); Notification has its own too
  ([notification-api.md](docs/notification-api.md#get-quarantine-operational)).
- Shutdown of every service (`SIGTERM`, `SIGINT`): stop taking messages, let the message in
  progress finish, close HTTP and the connections, in at most 8 seconds. A message waiting for the
  database is not acked; NATS delivers it again after the restart.
- Time limits: 5 s for every SQL statement of a service's own pool (`statement_timeout`; not for
  migrations), with 6 s on the client side (`query_timeout`) for a connection that silently stops
  answering, and 5 s for acquiring a connection (`connectionTimeoutMillis`), all `503` in an HTTP
  request; 5 s for a NATS publish, 2 s for a health check.

## Runtime and deployment

[`compose.yaml`](compose.yaml) runs the whole system with `docker compose up --build -d`
([ADR-0016](docs/adr/0016-compose-and-service-containers.md)):

| Container | Image | Waits for | Restart |
|---|---|---|---|
| `nats` | `nats:2.14-alpine`, JetStream on volume `nats-data` | – | – |
| `postgres` | `postgres:18-alpine`, volume `postgres-data`, roles and databases from `infra/postgres/init` | – | – |
| `nats-setup` | [`packages/messaging/Dockerfile`](packages/messaging/Dockerfile): only `@tt/messaging` and its dependencies, runs `setupNats` | `nats` healthy | none (one-off) |
| `shipment-migrate` / `tracking-migrate` / `sla-migrate` / `notification-migrate` | the service's image, runs its migrations as `*_owner` | `postgres` healthy | none (one-off) |
| `shipment-service` | [`apps/shipment-service/Dockerfile`](apps/shipment-service/Dockerfile) | `postgres`, `shipment-migrate`, `nats-setup` | `unless-stopped` |
| `scan-ingestion-service` | [`apps/scan-ingestion-service/Dockerfile`](apps/scan-ingestion-service/Dockerfile) | `nats-setup` | `unless-stopped` |
| `tracking-service` | [`apps/tracking-service/Dockerfile`](apps/tracking-service/Dockerfile) | `postgres`, `tracking-migrate`, `nats-setup` | `unless-stopped` |
| `sla-monitoring-service` | [`apps/sla-monitoring-service/Dockerfile`](apps/sla-monitoring-service/Dockerfile); `SLA_GRACE_PERIOD=PT10S` for the demo | `postgres`, `sla-migrate`, `nats-setup` | `unless-stopped` |
| `notification-service` | [`apps/notification-service/Dockerfile`](apps/notification-service/Dockerfile) | `postgres`, `notification-migrate`, `nats-setup` | `unless-stopped` |

- Each service image is `node:24-alpine` with the service, the workspace packages it imports and
  their production dependencies, run as `node --import tsx src/main.ts` by the user `node`.
- Configuration is only environment variables. Connection URLs are composed in `compose.yaml` from
  the passwords in `.env`; each container gets only what it needs (a migrate container only its
  owner URL, a service only its runtime-role URL). No secret is in an image.
- The container health check is the service's `GET /health/ready` (ADR-0012). Ports are published
  on `127.0.0.1` only (3001–3005; NATS 4222 and 8222, Postgres 5432).
- Startup: HTTP first; the NATS connection is made in the background and retried without a limit.
  NATS unreachable → wait (logged at most about every 30 s); stream or consumer missing or outdated
  → exit. Only once connected and verified does Tracking start consuming, Shipment start its outbox
  relay, SLA monitoring start consuming and its relay, Notification start consuming, and Scan Ingestion accept scans. An unreachable Postgres or a pending migration still
  ends the process; the restart policy starts it again.
- Every service logs a lost and a restored NATS connection once each.
- Development mode: `pnpm infra:up` starts only `nats` and `postgres`; the services run on the host
  with `pnpm dev:*`. The two modes use the same ports and must not run at the same time.

## Limits and known trade-offs

- **TypeScript at runtime.** The containers run the sources with tsx, like the integration tests.
  Every start compiles, which costs start-up time and memory, and tsx and esbuild are in the
  images. Production would build one JavaScript bundle per service and run it with plain `node`.
- **Setup is a separate step.** The services do not start their NATS work, or start at all for
  the database, before `nats-setup` and their migration have run. If `nats-setup` fails at
  `compose up`, the services are not started; run `docker compose up -d` again.
- **The NATS setup is verified once**, after the first connection. A stream deleted later is
  noticed by Scan Ingestion's readiness and failed publishes and fetches, not by an exit.
- **Waiting looks healthy for Shipment, Tracking, SLA monitoring and Notification.** A service started while NATS is down is
  ready (its database works) although the consumers do not consume and Shipment's outbox grows; only
  `checks.nats` and the logs show it (ADR-0012).
- **No orchestrator.** Docker restarts a container that exits, not one that is unhealthy. There is
  one instance per service; for Tracking an advisory lock enforces it. SLA monitoring and
  Notification would be safe with two instances (ADR-0018, ADR-0019).
- **Reads are incomplete during a rebuild.** While Tracking replays the stream, its answers can be
  older or shorter than before; they say so (`rebuilding: true`), and an unknown shipment answers
  `503` instead of `404`. During the reset itself (before the replay) Tracking is stopped and does
  not answer at all ([ADR-0017](docs/adr/0017-tracking-rebuild-by-event-replay.md)).
- **A lost Tracking database is detected only at startup, and only when it is empty.** One emptied
  while Tracking runs, or restored from an older backup, is not detected; run `pnpm tracking:rebuild`
  after any restore (ADR-0017 R8).
- **SLA: `PENDING` past the deadline.** A missed deadline becomes an incident at the next scheduler
  round (`SLA_CHECK_INTERVAL`, default 10 s); until then `GET /sla/:id` shows `PENDING`.
- **SLA: no incidents while the consumer is behind or NATS is down.** The deadline scheduler runs only
  while the consumer `sla-monitoring` has caught up and NATS is connected (ADR-0018 S2), so a backlog
  or an outage delays every `NOT_DELIVERED_IN_TIME`. On the first start the whole history is read
  before any deadline is checked.
- **SLA: no copy-conflict detection.** Two copies of an event with the same `eventId` and different
  content are not detected by SLA monitoring (Tracking detects them); a repeated registration keeps
  the first stored deadline, and the earliest delivery counts.
- **SLA: a breach can be resolved later without an event.** A delivery that happened on time but is
  reported after the breach resolves the incident; the `sla.breached` already published stays.
- **SLA: a lost `sla_db` is not detected.** Unlike Tracking, SLA monitoring starts on an emptied
  database; its consumer continues from its position, so the history is not read again.
- **Notification: no correction after a resolved incident.** `sla.breached` is notified once; a
  later resolution publishes no event (ADR-0018 S3), so the recipient is never told that the breach
  was resolved. Sent notifications are never changed (ADR-0019).
- **Notification: the whole history on the first start.** The consumer `notification` reads the
  whole stream (`DeliverPolicy All`), so its first start sends a notification for every delivery
  and breach in the history. Acceptable for a simulation; a real service would skip old events.
- **Notification: a log line can be lost.** Sending is the `SENT` row plus a log line written after
  the commit. A crash between the two loses the line, not the notification; a redelivery never
  writes it twice.
- **Notification: pending for ever without a registration.** A notification of a shipment that is
  never registered stays `PENDING_RECIPIENT`; only `GET /metrics` (`pendingRecipient`) shows it.
- **One machine, local credentials.** Passwords come from `.env`, not a secret store, and are
  visible to anyone who can inspect the containers.
- **The two modes share ports**, so the system in compose and `pnpm dev:*` cannot run side by
  side.

## Further reading

- [EVENTS.md](EVENTS.md) – event catalogue and contracts
- [docs/shipment-api.md](docs/shipment-api.md) – Shipment Service HTTP contract
- [docs/scan-ingestion-api.md](docs/scan-ingestion-api.md) – Scan Ingestion Service HTTP contract
- [docs/tracking-api.md](docs/tracking-api.md) – Tracking Service HTTP contract
- [docs/sla-api.md](docs/sla-api.md) – SLA Monitoring Service HTTP contract
- [docs/notification-api.md](docs/notification-api.md) – Notification Service HTTP contract
- [RUNBOOK.md](RUNBOOK.md) – operational procedures
- [docs/adr/README.md](docs/adr/README.md) – architecture decision records
- [docs/tracking-projection.md](docs/tracking-projection.md) – tracking projection rules
- [docs/acceptance-scenarios.md](docs/acceptance-scenarios.md) – acceptance scenarios
- [README.md](README.md) – how to run the system and the tests
- [AI_USAGE.md](AI_USAGE.md) – AI usage log
