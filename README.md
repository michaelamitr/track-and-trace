# Track & Trace

An event-driven parcel tracking system. Shipments are registered over HTTP, depot scanners report
scans, and a tracking service builds each shipment's status and history from the events. The
services communicate only through NATS JetStream and each owns its own PostgreSQL database.

| Service | Port | What it does |
|---|---|---|
| Shipment | 3001 | Registers shipments and publishes `shipment.registered` through an outbox ([API](docs/shipment-api.md)) |
| Scan Ingestion | 3002 | Accepts scans and publishes `parcel.*` events ([API](docs/scan-ingestion-api.md)) |
| Tracking | 3003 | Consumes the events and serves status, history and anomalies ([API](docs/tracking-api.md)) |
| SLA Monitoring | 3004 | Watches delivery deadlines, opens SLA incidents and publishes `sla.breached` ([API](docs/sla-api.md)) |
| Notification | 3005 | Sends simulated notifications of deliveries and missed deadlines, one per shipment and type ([API](docs/notification-api.md)) |

Each service serves its OpenAPI UI at `/docs`.

## Requirements

- Docker with Compose v2
- For development and tests: Node.js 24 and pnpm 12.16.1 (the version in `packageManager`)

## Configuration

```sh
cp .env.example .env
```

Set your own passwords in `.env` (letters and digits only). An existing `.env` needs the SLA and
Notification entries of `.env.example` (`SLA_OWNER_PASSWORD`, `SLA_SERVICE_PASSWORD`,
`NOTIFICATION_OWNER_PASSWORD`, `NOTIFICATION_SERVICE_PASSWORD` and, for development mode, the
`SLA_*DATABASE_URL` and `NOTIFICATION_*DATABASE_URL`); on an existing Postgres volume, create the
missing databases once as described in [`infra/postgres/init/03-sla.sh`](infra/postgres/init/03-sla.sh)
and [`infra/postgres/init/04-notification.sh`](infra/postgres/init/04-notification.sh). `.env` is not
committed and never copied into an image.

## Run the whole system

```sh
docker compose up --build -d
docker compose ps
```

This starts NATS and Postgres, creates the stream and the consumers (`nats-setup`, its own image
from `packages/messaging`), runs the migrations of each database (`shipment-migrate`,
`tracking-migrate`, `sla-migrate`, `notification-migrate`) and then the five services. Compose sets
`SLA_GRACE_PERIOD=PT10S` (default `PT15M`) so that the demo's SLA incidents appear within seconds.
The services are published on `127.0.0.1` only. Logs: `docker compose logs -f <service>`; more in
[RUNBOOK.md](RUNBOOK.md).

```sh
docker compose stop     # stop, keep containers and data
docker compose down     # remove the containers, keep the data volumes
```

## Development mode

Only NATS and Postgres run in Docker; the services run on the host with `tsx watch`:

```sh
pnpm install
pnpm infra:up           # nats + postgres only
pnpm nats:setup
pnpm db:migrate
pnpm dev:shipment       # and/or dev:scan-ingestion, dev:tracking, dev:sla, dev:notification
```

Rebuild Tracking's database from the stream (event replay, AC-05):

```sh
pnpm tracking:rebuild                # compose mode: stops and starts tracking-service itself
pnpm tracking:rebuild --no-compose   # development mode: stop pnpm dev:tracking first
```

It empties `tracking_db` (also the quarantine), lets Tracking replay the stream and compares the
result with the old read model. Details and exit codes: [RUNBOOK.md](RUNBOOK.md#rebuilding-tracking-event-replay).

Do not run both modes at the same time: they use the same ports (3001–3005). Stop the service
containers first with
`docker compose stop shipment-service scan-ingestion-service tracking-service sla-monitoring-service notification-service`.
For `pnpm demo` against `pnpm dev:sla`, set `SLA_GRACE_PERIOD=PT10S` in `.env`.

## Demo and simulator

[`tools/scan-simulator`](tools/scan-simulator/src) is a command-line scanner and e-shop. It only
uses the HTTP APIs (`POST /shipments`, `POST /scans`, `GET /tracking/...`, `GET /sla/...`,
`GET /notifications/...`), never a database or NATS. Start the system first (`docker compose up --build -d`, or development mode), then:

```sh
pnpm install
pnpm demo                          # all scenarios, then checks Tracking, SLA Monitoring and Notification
pnpm simulate <scenario> [options] # one scenario, e.g. pnpm simulate late
pnpm simulate --help
```

Both write data to the running system. Every run uses its own `orderReference` prefix, so runs
can be repeated.

| Scenario | What it sends |
|---|---|
| `normal` | Registration, then `ACCEPTED`, `ARRIVED_AT_HUB`, `OUT_FOR_DELIVERY`, `DELIVERED` in order. |
| `duplicate` | Like `normal`, but one scan is sent twice with the same `eventId` and content (AC-02). |
| `out-of-order` | The same four scans, later ones first; their `occurredAt` stays chronological (AC-03). |
| `late` | After `DELIVERED` and a pause, a hub scan whose `occurredAt` is before the delivery (R6). |
| `many` | Several shipments (`--shipments`, default 3), their scans interleaved. |
| `sla-breach` | Registration with `expectedDeliveryAt` = now (whole seconds) and no scan: the deadline is missed (AC-08). |
| `sla-resolved` | The same registration; waits until SLA Monitoring shows `BREACHED`, then sends `DELIVERED` with `occurredAt` 5 s before the effective deadline it reports: late data proving on time. |

Options: `--shipments <n>`, `--delay <ms>` between sends (default 200), `--late-delay <ms>`
(default 2000), `--max-attempts <n>`; `pnpm demo` also accepts `--many <n>` and `--timeout <s>`
(default 60, also the limit for `sla-resolved` to see `BREACHED`). Service URLs: `--shipment-url`,
`--scan-ingestion-url`, `--tracking-url`, `--sla-url`, `--notification-url`, or `SHIPMENT_URL`,
`SCAN_INGESTION_URL`, `TRACKING_URL`, `SLA_URL`, `NOTIFICATION_URL` (defaults
`http://127.0.0.1:3001`–`3005`). The two SLA scenarios need a
short grace period in SLA Monitoring (compose: `PT10S`); with the default `PT15M` they time out.

How the simulator behaves:

- **eventId.** Every physical scan gets its `eventId` (a random UUID) once. A duplicate or a
  retry sends the same request again.
- **Retries.** A `500`, a `503` or a network error (including a 5-second timeout) is resent with
  the same `eventId` after 250 ms, 500 ms, 1 s, ... (5 attempts by default, AC-07); the copies are
  duplicates and count once. A registration is resent the same way, with the same `orderReference`.
- **Times.** The `201` carries no registration time, so each shipment's scans are timed from the
  simulator's clock right after the `201`, plus 2 seconds (a margin for a clock difference between
  the host and the containers), a few seconds apart. A scan is sent only once its `occurredAt` is
  at least 2 seconds in the past. This keeps `shipment.registered` first in the history and no
  `occurredAt` in the future, and the demo still takes only seconds per scenario. `sla-resolved`'s
  delivery is timed from the effective deadline instead; it is in the past once the shipment is
  `BREACHED`.

`pnpm demo` waits for `GET /health/ready` of all five services, runs `normal`, `duplicate`,
`out-of-order`, `late`, `many` (3 shipments), `sla-breach` and `sla-resolved`, then polls Tracking,
SLA Monitoring and Notification until each shipment shows the expected result or the timeout passes.
For each shipment it prints the status, last location, history (time, status, facility), anomaly
counts, SLA status and notifications, and a ✓ or ✗ for each expectation:

- status `DELIVERED` (`REGISTERED` for `sla-breach`);
- history entries: 5 (registration + 4 scans; the duplicate counts once), 6 for `late`, 1 for
  `sla-breach`, 2 for `sla-resolved`;
- 0 after-delivery anomalies (a ✗ here usually means the host and container clocks differ by
  more than the 2-second margin);
- SLA: `MET` for the first five scenarios (AC-09), `BREACHED` with reason `NOT_DELIVERED_IN_TIME`
  for `sla-breach` (AC-08), `RESOLVED` for `sla-resolved`;
- notifications (`GET /notifications/:id`): exactly one `DELIVERED`, `SENT`, for the first five
  scenarios (also `duplicate`: AC-02), exactly one `SLA_BREACHED`, `SENT`, for `sla-breach` (AC-08),
  and `SLA_BREACHED` plus `DELIVERED`, both `SENT` and nothing else, for `sla-resolved` (the breach
  notification stays; no correction is sent).

The SLA scenarios take about 20–30 seconds with `PT10S`: the grace period plus up to one check
interval.

The exit code is 1 if any expectation fails, the timeout passes, or a registration or scan was
not accepted.

**"Lost database" demo (AC-05).** After `pnpm demo`, rebuild Tracking from the stream:

```sh
pnpm demo
pnpm tracking:rebuild
```

The rebuild empties `tracking_db`, Tracking replays every event of the stream, and the comparison
prints `identical: N shipments, M history entries, K conflicts`: the same read model as before,
including the duplicate, out-of-order and late scans.

**Demo step 8: the replay sends no notification twice.** Before the rebuild, note
`notifications.sent` from Notification's metrics; after it, check that the number is unchanged:

```sh
curl -s http://127.0.0.1:3005/metrics   # note notifications.sent
pnpm tracking:rebuild
curl -s http://127.0.0.1:3005/metrics   # notifications.sent is the same
```

The rebuild recreates only the consumer `tracking` and publishes nothing, so no message reaches the
consumer `notification` again ([ADR-0019](docs/adr/0019-notification-service.md)).

## Tests

```sh
pnpm typecheck
pnpm test               # unit tests
pnpm test:integration   # needs Docker; starts its own containers (Testcontainers)
```

The integration tests never use the compose containers or volumes.

## Documentation

- [ARCHITECTURE.md](ARCHITECTURE.md): services, guarantees, failure strategy, deployment, limits
- [EVENTS.md](EVENTS.md): event catalogue and contracts
- [RUNBOOK.md](RUNBOOK.md): operational procedures
- [docs/adr/](docs/adr/README.md): architecture decision records
- [docs/acceptance-scenarios.md](docs/acceptance-scenarios.md): acceptance scenarios
- [AI_USAGE.md](AI_USAGE.md): AI usage log
