# ADR-0017: Tracking rebuild by event replay

Status: Accepted (recorded 2026-12-09)

Amends [ADR-0006](0006-shared-messaging-package.md) and [ADR-0014](0014-tracking-stores-every-message.md). Implemented in lesson 4.1.

## Context

Assignment 8.3 and AC-05 ([acceptance-scenarios.md](../acceptance-scenarios.md)): when Tracking's
database is lost or wrong, its state must be rebuilt by replaying the events. Everything in
`tracking_db` except the quarantine is derived from the stream
([ADR-0014](0014-tracking-stores-every-message.md)), and the stream keeps every event
(`max_age` 0). What was missing:

- a way to make the durable consumer `tracking` read the stream from the start again;
- a guarantee that the running service and a rebuild never work at the same time, and that only
  one instance of Tracking runs (ADR-0014 assumed it, nothing enforced it);
- a decision on the quarantine (left open by the ADR-0014 amendment of 2026-11-25);
- a check that the rebuilt read model equals the old one;
- what the API answers while the replay runs;
- a way to see the consumer's backlog without the NATS CLI (assignment 15.2).

## Decision

### R1 Reading from the start

The rebuild deletes the durable consumer `tracking` and creates it again with the declared config
(`resetConsumer` in `@tt/messaging`: delete, then `ensureConsumer`, deliver policy `All`). Tracking
then replays the stream with its normal processing code. There is never a second consumer or a
second processing path.

### R2 Only one holder at a time

A Postgres session advisory lock with one fixed key (`INSTANCE_LOCK_KEY` in
[`instance-lock.ts`](../../apps/tracking-service/src/instance-lock.ts)), used by the service and
by the rebuild.

- Tracking takes it at startup on a dedicated connection (not a pool client), after the migration
  check and before HTTP and NATS. Held by another session: fatal "Tracking is already running or a
  rebuild is in progress", exit 1.
- Tracking keeps the connection for its whole life. If the connection is lost, Postgres releases
  the lock: Tracking stops fetching messages and takes the lock again with the backoff of
  [ADR-0015](0015-consumer-failure-handling.md) rule 2 (1 s doubling to 30 s, warn), then resumes.
  If Postgres answers but another session holds the lock: fatal, shutdown, exit 1.
- The pause is a generic hook of `consumeEvents`: `beforeFetch` is awaited before every fetch.
  `@tt/messaging` knows nothing about the lock.
- This also enforces the single instance of ADR-0014. The shutdown releases the lock after the
  consumer has stopped.

### R3 Quarantine

The rebuild empties `quarantined_events` together with the other tables and prints how many rows
it deletes, per reason. The replay quarantines again what still cannot be processed.

### R4 The command `pnpm tracking:rebuild`

Runs on the host with `TRACKING_MIGRATIONS_DATABASE_URL` (`tracking_owner`) and `NATS_URL` from
`.env` ([`src/rebuild/`](../../apps/tracking-service/src/rebuild)). Steps, in this order:

1. Compose mode (default): `docker compose stop tracking-service`. Dev mode (`--no-compose`):
   nothing; the operator stops and starts `pnpm dev:tracking`.
2. Take the lock without waiting. Held: print how to stop Tracking in both modes, exit 2.
3. Read the rebuild marker (R6). Present: a previous rebuild did not finish; skip the snapshot.
4. Snapshot (R5), unless skipped.
5. Delete and recreate the consumer (R1).
6. One transaction: `TRUNCATE received_messages, shipment_tracking, tracking_history,
   tracking_conflicts, quarantined_events` and insert the marker. Never `pgmigrations`.
7. Release the lock. Compose mode: `docker compose start tracking-service`. Dev mode: print
   "Start Tracking now (pnpm dev:tracking)".
8. Wait until Tracking has deleted the marker: poll every 500 ms, at most `--timeout` seconds
   (default 120), progress at most every 2 s (the consumer's pending messages from NATS). Timeout:
   a hint (Tracking logs, `GET /metrics`), exit 1.
9. Compare with the snapshot and print a summary.

Exit codes: 0 done (identical, or nothing to compare); 1 failure, timeout or differences; 2 refused
because the lock is held. The `docker compose` calls are behind a small interface, so tests use a
fake.

**Order of 5 and 6, and reruns.** A crash between 5 and 6 leaves the old rows and a consumer at
the start of the stream; replaying over stored rows gives the same result, because
`received_messages` is keyed by stream sequence (ADR-0014). The other order could leave an empty
database with the consumer at the end of the stream: nothing would ever be replayed. A rerun after
any failure is safe: every step either changes nothing or is repeated as a whole, and the marker
tells a rerun that the read model may be incomplete.

### R5 Comparison

The snapshot holds `shipment_tracking` without `updated_at` (processing time), `tracking_history`
and `tracking_conflicts`, read in a deterministic order, times compared as instants. After the
replay the read model must be identical: the command prints "identical: N shipments, M history
entries, K conflicts", or up to 10 concrete differences and exits with 1. The counts of
`received_messages` and of quarantine rows per reason are printed before → after for information
only; they may differ (for example a `PROCESSING_FAILED` message that is processed after a code
fix). Without a snapshot (empty read model, as after a lost database, or a previous rebuild that
did not finish) there is nothing to compare. The snapshot is kept in memory only.

### R6 The API during a rebuild

- Table `rebuild_state` (at most one row, `started_at`): the marker, inserted in step 6.
- Tracking deletes the marker when the consumer has caught up: after a message was handled
  (processed or quarantined, then acked) whose delivery info said that no further messages were
  pending, or after a fetch returned no message. `@tt/messaging` adds `pending` to
  `MessageMetadata` and an `onIdle` callback to `consumeEvents`, both generic.
- Every `200` of `GET /tracking/:shipmentId`, `/history`, `/anomalies` and `GET /quarantine` has
  `rebuilding: boolean`, read in the same SQL statement as the data.
- An unknown shipment while the marker exists: `503` `REBUILD_IN_PROGRESS` with `Retry-After: 5`
  instead of `404`. Without the marker, unchanged.
- `/health/ready` is unchanged.

### R7 `GET /metrics`

An operational endpoint of Tracking, in OpenAPI:

```json
{ "rebuilding": false, "consumer": { "name": "tracking", "pending": 0, "ackPending": 0, "redelivered": 0 } }
```

`consumer` is read from NATS at request time (`num_pending`, `num_ack_pending`,
`num_redelivered`) with a 1-second limit; `null` when NATS is not connected or does not answer.
`rebuilding` is `null` when the database is unavailable or a statement hits its time limit: the
endpoint answers `200` during a database outage, when the backlog matters most.
Fields can be added later (the other counters of assignment 15.2, other services).

Tracking still publishes nothing, so a replay creates no new business events and no new
notifications.

## Rejected alternatives

- **A new durable consumer with another name** for the replay: two consumers of the same
  messages, the old one keeps its position, and the setup no longer matches the declared config.
- **A separate rebuild process with its own consumer**: a second processing path that could differ
  from the service's.
- **Detecting a running Tracking through NATS** (for example the consumer's waiting pulls): only
  indirect, and racy; it says nothing about a Tracking that waits for the database.
- **Only runbook steps** (stop, `nats consumer rm`, `TRUNCATE`, start): easy to do in the wrong
  order, no lock, no comparison.
- **Keeping the quarantine**: its rows would refer to stream sequences of a previous run, and a
  replay would quarantine the same `INVALID` messages again next to them.
- **Manual comparison**: nobody would do it, and it is easy to miss one row.
- **`503` for every read during a rebuild**: a shipment that is already replayed can be answered;
  `rebuilding: true` says that the data may be incomplete.
- **The consumer's lag in every response**: the lag is per consumer, not per shipment, and it is
  almost never 0 in normal operation, so it would not tell a client whether its shipment is up to
  date. It is an operational metric (R7).

## Consequences

- Positive: AC-05 is one command; the read model is rebuilt by the normal processing code and
  checked against the old one.
- Positive: the lock makes a rebuild and a running Tracking, and two instances, impossible.
- Positive: clients can tell an incomplete answer (`rebuilding`) from a final one, and an
  unknown shipment during a rebuild is not a misleading `404`.
- Negative: reads are incomplete during a rebuild, and Tracking is stopped during the reset (steps
  1–7). The flag says so, but the data is still missing until the replay reaches it.
- Negative: the quarantine is emptied: an operator who needs its rows exports them first
  (`GET /quarantine`), see the [RUNBOOK](../../RUNBOOK.md).
- Negative: the snapshot is in memory: after a timeout or a crash in steps 7–9 the comparison is
  lost, and a rerun cannot compare.
- Negative: the marker is deleted when the consumer has nothing pending. A message naked for a
  later delivery (ADR-0015 rule 3) is not pending, so the rebuild can finish before that message
  is processed or quarantined.
- Negative: a pull that was already waiting when the lock connection was lost can still deliver
  one message; it is processed like any other (idempotent by stream sequence).

## Amendment 2026-12-10

### R8 Tracking refuses to start when its database was lost

Before this amendment, Tracking started on an empty `tracking_db` (lost and migrated again, or
emptied by hand) and consumed from where its consumer stood: every earlier event was missing from
the read model, and nothing said so.

At startup, once NATS is available and the stream and the consumer `tracking` are verified, and
before the consumer starts (the same place as the check for an outdated setup,
[ADR-0016](0016-compose-and-service-containers.md)), Tracking checks
([`lost-database.ts`](../../apps/tracking-service/src/lost-database.ts)):

- the rebuild marker (R6) exists: no check, a rebuild is replaying into an empty database;
- otherwise the database counts as lost when `received_messages` and `quarantined_events` have no
  rows and the consumer info says that the consumer has acked at least one delivery
  (`ack_floor.consumer_seq > 0`).

A lost database ends the startup like an outdated setup: fatal "Tracking's database is empty, but
consumer tracking has already acked N deliveries: Tracking's data was lost. Run pnpm
tracking:rebuild …", exit 1, no connection string in the log. In compose the container then
restarts in a loop until `pnpm tracking:rebuild` has run (see the [RUNBOOK](../../RUNBOOK.md)). The
error is a `StartupCheckFailedError` ([ADR-0006](0006-shared-messaging-package.md) amendment
2026-12-10), so `startNatsInBackground` ends the startup with it instead of retrying. A database
that does not answer the check's query is a `DatabaseUnavailableError`: the check is retried and
logged as `startup check failed, will retry` with that error, not as waiting for NATS.

The check is sound because every acked message is recorded first: a processed one in
`received_messages` (in the transaction that commits before the ack), an invalid or failing one in
`quarantined_events` (ADR-0015). Rows are only deleted by the rebuild, which sets the marker in the
same transaction. The stream keeps every event (`max_age` 0), so the server never moves the ack
floor over an unacked message it has dropped.

**Why `ack_floor.consumer_seq` and not stream sequences.** The consumer sequence counts only the
deliveries of this consumer; the stream sequence counts every message of the stream. Comparing
`ack_floor.stream_seq` (or the stream's first or last sequence) with an empty database would need a
guarantee that the server never moves this filtered consumer's floor over messages Tracking does
not receive, for example `sla.breached` later, and that is not verified: a false alarm would stop
the service. A test shows that messages outside the filter, before, between and after Tracking's
own deliveries, do not raise `ack_floor.consumer_seq`.

**Limits.**

- Checked only at startup. A database emptied while Tracking runs is not detected, and once new
  messages are processed into it the next startup does not detect it either.
- A database restored from an older backup is not empty, so it is not detected: the events
  between the backup and the consumer's position are missing. After any restore, run
  `pnpm tracking:rebuild`.
