# Track & Trace

An event-driven parcel tracking system. Shipments are registered over HTTP, depot scanners report
scans, and a tracking service builds each shipment's status and history from the events. The
services communicate only through NATS JetStream and each owns its own PostgreSQL database.

| Service | Port | What it does |
|---|---|---|
| Shipment | 3001 | Registers shipments and publishes `shipment.registered` through an outbox ([API](docs/shipment-api.md)) |
| Scan Ingestion | 3002 | Accepts scans and publishes `parcel.*` events ([API](docs/scan-ingestion-api.md)) |
| Tracking | 3003 | Consumes the events and serves status, history and anomalies ([API](docs/tracking-api.md)) |

SLA monitoring and Notification are planned. Each service serves its OpenAPI UI at `/docs`.

## Requirements

- Docker with Compose v2
- For development and tests: Node.js 24 and pnpm 12.16.1 (the version in `packageManager`)

## Configuration

```sh
cp .env.example .env
```

Set your own passwords in `.env` (letters and digits only). `.env` is not committed and never
copied into an image.

## Run the whole system

```sh
docker compose up --build -d
docker compose ps
```

This starts NATS and Postgres, creates the stream and the consumers (`nats-setup`, its own image
from `packages/messaging`), runs the migrations of each database (`shipment-migrate`,
`tracking-migrate`) and then the three services.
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
pnpm dev:shipment       # and/or dev:scan-ingestion, dev:tracking
```

Do not run both modes at the same time: they use the same ports (3001–3003). Stop the service
containers first with `docker compose stop shipment-service scan-ingestion-service tracking-service`.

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
