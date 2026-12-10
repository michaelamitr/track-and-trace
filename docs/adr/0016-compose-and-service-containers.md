# ADR-0016: Compose and service containers

Status: Accepted (recorded 2026-12-04)

Amends [ADR-0006](0006-shared-messaging-package.md) and
[ADR-0012](0012-readiness-reflects-request-path.md). Implemented in lessons 2.5 and 3.5.

## Context

The assignment (12.1) requires that `docker compose up --build -d` starts the whole system: an
image per service, configuration by environment variables, persistent volumes, health checks,
reconnection after a dependency recovers, and repeatable initialisation of the stream, the
databases and the migrations.

So far only NATS and Postgres run in compose. The services run on the host with `pnpm dev:*`,
after `pnpm nats:setup` and `pnpm db:migrate`, and every service exits at startup when NATS is
unreachable ([ADR-0006](0006-shared-messaging-package.md)). In compose the containers start in
parallel and can be restarted one at a time, so a service that needs NATS at the moment it starts
fails as soon as NATS is late or restarting.

## Decision

### 1. One image per service, run with tsx

- Each service has its own `Dockerfile` (`apps/<service>/Dockerfile`, build context the repository
  root), based on `node:24-alpine`.
- pnpm is installed in the version of `packageManager` in `package.json`, and the dependencies are
  installed with `--frozen-lockfile --prod` for the service and its workspace packages only. The
  pnpm store is a build cache mount, not part of the image.
- The image holds the service, the workspace packages it imports and their production
  dependencies, nothing else: no tests, no `.env`, no `.git`
  ([`.dockerignore`](../../.dockerignore)).
- The service runs as **one process**, `node --import tsx src/main.ts`, like the integration
  tests, as the non-root user `node`. `tsx` becomes a runtime dependency of the services.
- Layers are ordered from the least to the most often changed: pnpm, the manifests and the lockfile,
  the installed dependencies, then the sources.

### 2. One-off setup containers

| Container | Image | Runs | Gets |
|---|---|---|---|
| `nats-setup` | its own, built from [`packages/messaging`](../../packages/messaging/Dockerfile) | `setup-cli.ts` of `@tt/messaging` (`setupNats`) | `NATS_URL` |
| `shipment-migrate` | the Shipment image | `migrate-cli.ts up` | the `shipment_owner` URL only |
| `tracking-migrate` | the Tracking image | `migrate-cli.ts up` | the `tracking_owner` URL only |

- They run to completion and are not restarted. Running them again is safe: `setupNats` and the
  migrations are idempotent.
- The services wait for them (`service_completed_successfully`) and for `postgres` (healthy) where
  they use it. NATS is reached through `nats-setup`, which waits for `nats` (healthy).
- `nats-setup` has its own image, built from `@tt/messaging`, the package that owns the stream and
  consumer configuration: the stream and the consumers belong to all services, not to one of them.
  The image holds only `@tt/messaging`, `@tt/contracts`, their production dependencies and tsx; no
  service code and no database credentials. It follows the conventions of rule 1, and `tsx` is a
  runtime dependency of `@tt/messaging` too.
- `docker compose up --build` builds it from the same commit as the services, so it applies exactly
  the stream and consumer configuration the services of that build verify.

### 3. Two modes, never at the same time

- `docker compose up --build -d`: the whole system.
- `pnpm infra:up` (`docker compose up -d --wait nats postgres`): only NATS and Postgres, for
  development with `pnpm nats:setup`, `pnpm db:migrate` and `pnpm dev:*`.

Both publish the services on the same host ports (3001–3003), so the services must not run in
compose and with `pnpm dev:*` at the same time.

### 4. Services start without NATS

HTTP starts immediately. The NATS connection is made in the background and retried without a
limit. The two cases are kept apart:

| At startup | Then |
|---|---|
| NATS unreachable (no connection, or JetStream does not answer yet) | Keep waiting and log it; the service stays up. |
| NATS reachable, but the stream or the service's consumer is missing or has an outdated config | Exit non-zero with the existing message ("Run `pnpm nats:setup` first."); the fail fast of ADR-0006 stays. |

Once connected and verified:

| Service | Starts | Until then |
|---|---|---|
| Tracking | its consumer | reads work; new events wait in the stream |
| Shipment | its outbox relay | registrations are accepted; the outbox keeps their events |
| Scan Ingestion | accepting scans | `POST /scans` answers `503` `DEPENDENCY_UNAVAILABLE` |

- Postgres at startup is unchanged: an unreachable database or a pending migration ends the
  process, and the restart policy starts it again.
- All services get `restart: unless-stopped`.
- A `SIGTERM` or `SIGINT` while the service still waits for NATS stops the waiting and ends within
  the 8-second deadline with exit code 0 ([ADR-0015](0015-consumer-failure-handling.md), rule 5).

### 5. Readiness of Scan Ingestion checks the stream

Scan Ingestion is ready only when JetStream answers a request for `LOGISTICS_EVENTS` (with a short
time limit). Before, it was ready when `nc.rtt()` succeeded, which can be true while JetStream does
not accept publishes yet, or when the stream is missing. Shipment and Tracking readiness is
unchanged: the database is required, NATS is reported for information
([ADR-0012](0012-readiness-reflects-request-path.md)).

### 6. Container health check

Each service's container health check is its `GET /health/ready`, called with the `wget` of the
base image (no extra packages).

### 7. Configuration

- Connection URLs for the containers are composed in `compose.yaml` from the passwords already in
  `.env`, e.g. `postgres://tracking_service:${TRACKING_SERVICE_PASSWORD}@postgres:5432/tracking_db`
  and `nats://nats:4222`. Nothing is added to `.env`, and no password is written twice.
- Each container gets only the variables it needs: a service gets its runtime-role URL, `NATS_URL`,
  `HOST` and its port; a migrate container gets only its owner-role URL.

### 8. Connection changes are logged once

`connectNats` in `@tt/messaging` logs, for every service: a disconnect (warning), a reconnect
(info), and, at startup, that the service is still waiting for NATS (info, at most about every
30 seconds). A long outage produces no stream of log lines.

## Consequences

- Positive: `docker compose up --build -d` starts the whole system, including the stream, the
  consumers and the migrations, in the right order and repeatably.
- Positive: a service whose container starts before NATS, or restarts while NATS is down, comes up
  and connects by itself; Shipment and Tracking serve HTTP meanwhile.
- Positive: a wrong NATS setup is still found at startup, not later at the first message.
- Positive: no secret is part of an image; each container holds only its own credentials.
- Positive: the containers run the same code as the integration tests (`node --import tsx`).
- Negative: every container start compiles TypeScript (tsx), which takes longer and needs more
  memory than running JavaScript; `tsx` and `esbuild` are in the images.
- Negative: a service started while NATS is down is "up" without doing its main work: Tracking
  does not consume and Scan Ingestion is not ready. This is visible in the logs and in `checks`.
- Negative: after `nats-setup` has failed (NATS down at `compose up`), compose does not start the
  services; run `docker compose up -d` again once NATS is back.
- Negative: the stream or consumer check is made once, after the first connection. A stream deleted
  later is noticed by Scan Ingestion's readiness and by failed publishes and fetches, not by an exit.
- Negative: Docker restarts a container that exits, but not one that is unhealthy; there is no
  orchestrator in compose.
- Neutral: the host ports are published on `127.0.0.1` only, as before.

## Amendment 2026-12-10

Rule 4 is generalised from the NATS setup to any startup check:

| At startup | Then |
|---|---|
| Connecting to NATS fails (no connection, or JetStream does not answer yet) | Keep waiting; log `waiting for NATS` (`step: "connect"`). |
| A startup check, or starting the NATS work, throws any other error (for example the database does not answer Tracking's lost-database check) | Keep retrying; log `startup check failed, will retry` with the error itself and `step: "verify"` or `"onReady"`. The error's type and message say what failed; it is no longer reported as waiting for NATS. |
| A startup check fails for a reason that waiting does not fix: the stream or consumer is missing or outdated, or Tracking's database was lost ([ADR-0017](0017-tracking-rebuild-by-event-replay.md) R8) | Exit non-zero with the check's message; the restart policy starts the service again. |

Each retry message is logged at most about every 30 seconds, each on its own (rule 8).

## Rejected alternatives

- Bundling each service into JavaScript (esbuild): smaller and faster images, but a build step
  whose output the tests do not run; recorded as a known limit in
  [ARCHITECTURE.md](../../ARCHITECTURE.md#limits-and-known-trade-offs).
- Running `nats-setup` from a service image (e.g. Scan Ingestion, which contains `@tt/messaging` and
  no database credentials): an arbitrary coupling. The stream and the consumers belong to all
  services, so tying their setup to one service is hard to explain, and a change to that service
  would rebuild the setup.
- One shared setup container for the stream and both databases: it would hold both owner
  passwords, and one service's migration could not run or fail on its own.
- Development only in containers: slower feedback than `tsx watch`, and debugging needs more set-up.
- Separate Docker URLs in `.env` (e.g. `SHIPMENT_DATABASE_URL_DOCKER`): every password would be
  written twice and could drift apart.
- Waiting for NATS with `waitOnFirstConnect` of the NATS client: the waiting cannot be stopped by
  a shutdown and logs nothing.
- Keeping the fail fast for an unreachable NATS and relying on the restart policy: the service
  restarts in a loop during a NATS outage, and Shipment and Tracking stop serving HTTP although
  they could.
