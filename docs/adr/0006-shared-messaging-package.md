# ADR-0006: Shared messaging package

Status: Accepted (recorded 2026-11-07, amended 2026-11-08, 2026-11-16, 2026-11-25, 2026-12-04 and 2026-12-09)

## Context

Every service publishes to or consumes from the `LOGISTICS_EVENTS` stream. The delivery guarantees
in [ARCHITECTURE.md](../../ARCHITECTURE.md) only hold if every service follows the same rules:
duplicate detection on publish, validation, and an ack only after the work is committed. The
stream and the durable consumers also need one agreed configuration.

## Decision

- One package, `@tt/messaging` ([`packages/messaging`](../../packages/messaging/src)), owns the
  stream and consumer configuration as code.
- A setup step (`pnpm nats:setup`, later a one-shot container in compose) creates and updates the
  stream and the durable consumers to the declared config (`setupNats`). Services only verify
  them at startup (`verifyStream`, `verifyConsumer`) and fail fast if they are missing.
- It also owns the publish and consume rules:
  - `publishEvent` validates the event with `LogisticsEventSchema` and publishes with
    `msgID = eventId`, so a retried publish within the duplicate window is stored once.
  - `consumeEvents` validates every message, acks only after the handler resolves and naks when
    it throws. Invalid messages are terminated (`term`), because redelivery cannot fix them.
- Services use only this package to talk to NATS and the official `@nats-io/*` v3 clients.

## Consequences

- Positive: the rules are implemented and tested once, with integration tests against a real
  NATS server; a config change is reviewed and versioned with the code.
- Positive: only the setup step needs rights to manage the stream and consumers; services do not
  (least privilege, lesson 2.5).
- Positive: config changes are applied once, at deploy, not by whichever service starts next.
- Negative: every service depends on the package, and a change to it affects all of them.
- Negative: services cannot start before the setup step has run.
- A handler must commit its database transaction before it resolves, and must be idempotent by
  `eventId`, because a failed ack or a nak leads to redelivery.

## Amendment 2026-11-16

`msgID = eventId` is no longer a rule for every producer but a per-producer choice. The Shipment
Service keeps it; Scan Ingestion publishes without `msgID`, so copies with the same `eventId` are
not dropped by JetStream and conflicts reach Tracking
([ADR-0010](0010-scan-ingestion-publishing.md)).

## Amendment 2026-11-25

The behaviour of `consumeEvents` on failure is defined in
[ADR-0015](0015-consumer-failure-handling.md): transient errors are retried inside the service,
permanent errors are naked with a growing delay and quarantined from the 5th delivery on, and
invalid messages are quarantined and acked instead of terminated. `max_deliver` is unlimited. The
ack after the handler resolves is unchanged.

## Amendment 2026-12-04

Services start without NATS ([ADR-0016](0016-compose-and-service-containers.md)). The startup
check distinguishes:

- **NATS unreachable** (no connection, or JetStream does not answer yet): the service keeps
  waiting in the background without a limit and logs it; HTTP is served meanwhile.
- **NATS reachable, but the stream or the service's consumer is missing or has an outdated
  config**: the service exits non-zero with the existing message. The fail fast for a missing setup
  stays.

The setup step now also runs as the one-off container `nats-setup` in compose. The consequence
"services cannot start before the setup step has run" now means: they do not start their NATS work
before it.

## Amendment 2026-12-09

For the rebuild by event replay of Tracking
([ADR-0017](0017-tracking-rebuild-by-event-replay.md)), `@tt/messaging` gained three generic
additions:

- `consumeEvents` option `beforeFetch`: awaited before every fetch, so a service can pause
  fetching. A rejection is retried like a failed fetch; `stop()` does not wait for it. Tracking
  uses it to fetch nothing while its instance lock is lost (ADR-0017 R2).
- `consumeEvents` option `onIdle`: called after a fetch returned no message, and after a message
  was acked whose delivery info said that nothing more is pending. An error in it is logged as a
  warning and changes nothing else. Tracking uses it to delete its rebuild marker (ADR-0017 R6).
- `MessageMetadata.pending`: the messages still pending for the consumer, from the delivery info of
  the message.

The package holds no service logic: it knows nothing about locks, rebuilds or databases. What the
hooks do is decided by the service that passes them. Without them `consumeEvents` behaves as
before. `resetConsumer` (delete, then `ensureConsumer`) is added for the rebuild command; services
still only verify their consumer at startup.

## Amendment 2026-12-10

`startNatsInBackground` (amendment 2026-12-04) no longer stops only on a `NatsSetupError`. A new
generic `StartupCheckFailedError` in `@tt/messaging` means "a startup check failed and waiting does
not help": the helper ends the startup with it, and the service exits. `NatsSetupError` extends it;
a service extends it for its own checks (Tracking's `LostDatabaseError`,
[ADR-0017](0017-tracking-rebuild-by-event-replay.md) R8). Any other error is retried as before,
but logged by step ([ADR-0016](0016-compose-and-service-containers.md) amendment 2026-12-10):
a failed connect as `waiting for NATS`, an error of `verify` or `onReady` as `startup check failed,
will retry` with the error itself, since the helper cannot know its source. The package still
knows nothing about databases.

## Rejected alternatives

- Each service talks to NATS on its own: the publish and ack rules drift between services.
- Creating the stream by hand or in compose: the config is not versioned with the code and
  differs between environments.
- Each service calls `ensureStream` and `ensureConsumer` on start: every service needs rights to
  change the stream, and during a deploy old and new versions overwrite each other's config.
- Terraform or Kubernetes (NACK): too heavy for this project.
- The stream by the setup step, consumers by each service: services would still need rights to
  change consumers.
