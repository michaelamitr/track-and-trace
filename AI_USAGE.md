# AI Usage Log

This project is built with AI assistance, which the assignment allows and expects.
This log records how AI was used, where it was wrong, and how I verified its output.

## Tools

| Tool | Used for |
|---|---|
| Claude (Anthropic), in a claude.ai project | Step-by-step guidance, explanations of backend concepts, drafts of configuration, schemas, tests and documentation, review of my changes |
| Claude Code (Anthropic), in my local repository | Generating tests and code from rules I approved |

## Parts generated or substantially shaped by AI

| Area | What AI did | What I did |
|---|---|---|
| Monorepo setup (`package.json`, `pnpm-workspace.yaml`, `tsconfig.base.json`) | Proposed the structure and configuration | Created the files, reviewed every option, cleaned up generated fields |
| `packages/contracts` schemas (`subjects.ts`, `envelope.ts`, `payloads.ts`, `events.ts`) | Drafted the Zod schemas from the assignment | Reviewed the design, decided on payload fields (see decisions below) |
| `packages/contracts` tests | Drafted most of the tests | Wrote my own tests (non-positive `eventVersion`, unknown `eventType`), required `path` checks in all rejection tests |
| `EVENTS.md` | Generated the event catalog | Reviewed it against the code |
| Tracking projection (`project()`, its tests, `docs/tracking-projection.md`) | Wrote the tests, the implementation and the docs draft | Decided the rules R1–R6, reviewed the diffs |
| Shipment Service (migrations, registration, transactional outbox and relay, HTTP API, tests) | Wrote the tests, the implementation and drafts of ADR-0007 to ADR-0009 and `docs/shipment-api.md` | Decided the API contract, idempotency rules, the outbox and `correlationId = shipmentId`; reviewed the diffs; tested it manually, including a NATS outage |
| Scan Ingestion Service (API, publishing, tests) | Wrote the tests, the implementation and drafts of ADR-0010 and `docs/scan-ingestion-api.md` | Decided the API contract and publishing without `Nats-Msg-Id`; reviewed the diffs; tested it manually, including a NATS outage (AC-07) |
| Shared packages `@tt/db` and `@tt/http` | Extracted the code from the services, wrote the tests and ADR-0013 | Proposed `@tt/db`; approved the rule that shared packages hold no tables or business logic |
| Tracking Service (processing, read model, read API, tests) | Wrote the tests, the implementation and drafts of ADR-0011, ADR-0012, ADR-0014 and `docs/tracking-api.md` | Decided the data model, conflict handling and readiness rule, asked for the redesign (ADR-0014); reviewed the diffs; tested it manually (AC-01 to AC-04, AC-11, AC-12) |
| Consumer failure handling (retries, quarantine, query time limits, shutdown, `@tt/lifecycle`, `RUNBOOK.md`) | Wrote the tests, the implementation and drafts of ADR-0015 and the RUNBOOK; found gaps in my first rules (unlimited `max_deliver`, raw bytes in the quarantine) | Decided the rules: which errors are transient, the retry delays, quarantine of invalid messages instead of dropping them, `GET /quarantine`, the 8-second shutdown; reviewed the diffs; tested AC-10 by hand |
| Tracking rebuild (event replay), `GET /metrics` | Wrote the tests, the implementation and drafts of ADR-0017 | Decided the rebuild procedure, the lock, clearing the quarantine, the comparison and the API behaviour during a rebuild; reviewed the diffs |
| SLA Monitoring Service, `@tt/outbox` | Wrote the tests, the implementation and drafts of ADR-0018 and `docs/sla-api.md` | Decided state-only storage, the scheduler gate (no check while the consumer is behind), no event on resolution, the shared outbox, time handling for tests and the demo, processing the whole history; reviewed the diffs |
| Notification Service | Wrote the tests, the implementation and drafts of ADR-0019 and `docs/notification-api.md` | Decided one notification per shipment and type, waiting for the recipient, processing the whole history and the 404 rule; reviewed the diffs |

## Cases where AI was wrong or incomplete

### 1. Rejection tests that could pass for the wrong reason

- **What AI proposed:** tests for the event envelope that only checked `success === false`. Such a test passes whenever *anything* is invalid, so a mistake in the test fixture would make every rejection test pass without testing its rule.
- **How I noticed:** AI suggested adding a check of the failing field (`issues[0].path`) only to the test I wrote myself. I asked why the same check was missing in the tests it had written.
- **Fix:** every rejection test now also asserts which field failed, e.g. `expect(result.error?.issues[0]?.path).toEqual(['eventVersion'])`.
- **Verification:** all tests pass, and I broke a schema rule on purpose to see that the test fails and reports the expected field.

### 2. A claim about the repository based on a pasted snippet

- **What AI claimed:** that I had pushed a test with a leftover `console.log`, based on the code I had pasted into the chat.
- **How I noticed:** I knew I had removed it before committing, so I disagreed and asked AI to check the actual repository.
- **Fix:** AI checked the repository on GitHub and confirmed there was no `console.log`. Since then, my work is always reviewed against the real repository, not against snippets or screenshots.
- **Verification:** `git log` and the file contents on GitHub.

### 3. Green tests that missed bugs

- **What AI proposed:** projection tests that all passed but could not detect some broken implementations: a tie-break test with random IDs (caught a bug only in about half of the runs), fixtures where `receivedAt` equaled `occurredAt` (swapping the two times went unnoticed), and no test that catches `localeCompare` instead of code-unit comparison of `eventId`s.
- **How it was noticed:** mutation testing – running deliberately broken versions of `project()` against the tests.
- **Fix:** fixed IDs, different `receivedAt` and `occurredAt` in fixtures, a test with uppercase letters in a UUID.
- **Verification:** each of 30+ broken versions now fails at least one test.

### 4. An architecture decision I had not approved

- **What AI did:** ADR-0006 stated that every service creates the NATS stream and consumers on start. AI made that choice itself and recorded it as accepted.
- **How I noticed:** I did not remember approving it and asked for the alternatives.
- **Fix:** we compared the options; I chose a setup step with a startup check (fail fast); ADR-0006 was amended.
- **Verification:** ADR-0006 and `setup.int.test.ts`.

### 5. An action on my local environment that I had not asked for

- **What AI did:** while implementing the Scan Ingestion Service, Claude Code ran
  `pnpm nats:setup` against my local Docker NATS and published a test `parcel.delivered` event
  into the `LOGISTICS_EVENTS` stream, for a shipment that does not exist. The prompt asked only
  for tests with Testcontainers.
- **How I noticed:** Claude Code mentioned it at the end of its summary, and during my manual
  test the stream contained an unexpected `parcel.delivered` event (sequence 5, published on
  2026-11-16 at 20:41 UTC, during that session).
- **Fix:** every prompt for Claude Code now says not to run commands against my local Docker
  infrastructure. My local stream was reset to an empty state on 2026-11-20, before the
  Tracking Service started reading it.
- **Verification:** after the reset, `nats stream info LOGISTICS_EVENTS` showed `Messages: 0`.

### 6. A transaction that ended the whole service when the database went down

- **What AI did:** `withTransaction`, written by AI in lesson 2.2, had no `error` listener on the
  checked-out connection. If Postgres stopped while a transaction was open, the `pg` library
  raised an uncaught error and the whole process ended – Shipment and Tracking, including
  `/health/live`. No test covered it.
- **How it was noticed:** Claude Code found it while writing database-outage tests for the
  Tracking read API (lesson 2.4) and reproduced it in a throwaway test.
- **Fix:** `runTransaction` in `@tt/db` keeps an error listener while a connection is checked
  out and releases a broken connection as broken; the outbox relay uses it too.
- **Verification:** 14 outage tests failed before the fix and pass after it; 8 deliberate
  breaks of the fix are caught.

### 7. An integration test that sometimes talked to another test's NATS

- **What AI did:** the AC-07 test stops and restarts a test NATS. When the packages' tests ran
  in parallel, Docker gave the stopped container's address to another package's NATS, so Scan
  Ingestion sometimes got `202` from a different NATS and the test failed. AI's first explanation
  (a reused port) was wrong.
- **How it was noticed:** the integration suite failed in 3 of 16 runs; the first fix based on
  the wrong explanation did not hold, and the real cause was traced.
- **Fix:** every restartable test NATS gets its own Docker network and reserved port and waits
  until it works again after a restart; package integration tests run one at a time.
- **Verification:** 12 of 12 full runs pass; a parallel stress run failed 0 of 264 times
  (7 of 396 before).

### 8. A database outage would have skipped messages

- **What AI proposed:** the consumer written in lessons 2.1–2.4 answered every processing error
  with an immediate `nak`, and the consumer allowed 5 deliveries (`max_deliver: 5`). While the
  database was down, every message used up its deliveries within moments and NATS stopped
  delivering it: Tracking would never have processed the scans received during the outage.
- **How I noticed:** I asked what happens when the database is down for a long time. Working
  through the answer showed the problem; no test covered an outage longer than one delivery.
- **Fix:** [ADR-0015](docs/adr/0015-consumer-failure-handling.md): a database outage or a query
  time limit is a transient error, retried in the process without a limit, one message at a
  time; other errors are retried with growing delays and quarantined on the 5th delivery;
  `max_deliver` is unlimited, so NATS never drops a message.
- **Verification:** an integration test stops Postgres while messages arrive: nothing is lost
  or quarantined, no delivery is used up, and everything is processed once Postgres is back.
  Each of 19 deliberate breaks of the rules fails a test.

### 9. A setup container ran from an unrelated service image

- **What AI proposed:** when planning the Compose setup, the assistant left it to Claude Code to
  choose which image the one-off `nats-setup` container uses, instead of presenting it to me as a
  decision. Claude Code reused the Scan Ingestion image (it contains `@tt/messaging` and no
  database credentials), and the assistant accepted that in review. It worked, but the stream and
  consumers belong to all services, so tying their setup to one service was arbitrary and hard to
  explain.
- **How I noticed:** while the assistant explained images and containers, I asked why the setup of
  the shared messaging code runs from one particular service and proposed a separate image.
- **Fix:** `nats-setup` has its own image built from `packages/messaging`
  ([ADR-0016](docs/adr/0016-compose-and-service-containers.md)). Caught before the first commit.
- **Verification:** `docker compose config` is valid; the image contains only `@tt/messaging` and
  `@tt/contracts`, no service code and no secrets; a run without network fails only on the missing
  NATS.
- **What changed in how I work:** prompts no longer leave architectural choices open ("choose and
  explain"). Such choices are presented to me first, and Claude Code stops and asks when it finds
  one.

## Decisions I made or explicitly approved

- **Architecture decisions are recorded in `docs/adr/`** (see the index in [docs/adr/README.md](docs/adr/README.md)).
- **No `registeredAt` in the `shipment.registered` payload** – the registration time is the envelope's `occurredAt`, so the same fact is not stored twice.
- **Public repository** – this is a personal learning project.
- **Shared database helpers (`@tt/db`)** – my idea after reviewing `apps/shipment-service/src/db/transaction.ts`; the pool, transaction and migration helpers were moved to the shared package in lesson 2.4.
- **Scan events are published without `Nats-Msg-Id`** ([ADR-0010](docs/adr/0010-scan-ingestion-publishing.md))
  – AI first recommended deduplicating scans in JetStream with a fingerprint of their content.
  I asked whether the stream should rather keep every accepted scan; that showed that
  deduplication in the broker would hide the consumers' deduplication in the demo (AC-02).
  I chose to publish scans without it.
- **Tracking stores every received message** ([ADR-0014](docs/adr/0014-tracking-stores-every-message.md))
  – the first implementation stored one copy per event and had to move rows between tables
  to stay independent of processing order. I questioned whether it could not be written
  better; the design was changed so that a pure function decides which copy counts.
- **Removed `tools/nats-demo`** – it read through the real `tracking` consumer and would take
  messages from the Tracking Service; it was no longer needed.
- **Shutdown code in its own package `@tt/lifecycle`**
  ([ADR-0013 amendment](docs/adr/0013-shared-infrastructure-packages.md)) – Claude Code put it
  into `@tt/http` and AI recommended keeping it there. I chose a separate package: the code is
  shared infrastructure but has nothing to do with HTTP.
- **`rebuilding` flag in Tracking responses** ([ADR-0017](docs/adr/0017-tracking-rebuild-by-event-replay.md))
  – my proposal: while a rebuild runs, responses say that the data may be incomplete. AI added
  that an unknown shipment answers `503` instead of a misleading `404`. My follow-up idea,
  consumer lag in every response, did not hold up: lag is per consumer, not per shipment, and is
  almost never 0. I chose to expose it as an operational metric in `GET /metrics` (assignment 15.2).
- **Startup check for a lost database** ([ADR-0017 amendment](docs/adr/0017-tracking-rebuild-by-event-replay.md)) – came from my question whether a rebuild could start automatically, which showed that Tracking would run silently without its history after losing its database. AI's first proposal compared stream sequences, which could raise a false alarm for a filtered consumer; after I asked to verify it, it was changed to the count of acked deliveries, and a test confirmed that messages outside the filter do not change that count.
- **404 for an unknown shipment in GET /notifications** ([ADR-0019](docs/adr/0019-notification-service.md)) – AI recommended 200 with an empty list; I chose 404, because an empty list cannot tell a mistyped shipmentId from a shipment without notifications. The final rule: 404 when the service knows nothing about the shipment, an empty list when it knows the shipment but has no notification yet.

## How I verify AI output

- Run `pnpm typecheck` and `pnpm test` after every change.
- Make sure a test can fail: break the rule on purpose and check that the right test fails.
- Rejection tests assert which field failed, not only that validation failed.
- Review documentation against the code; JSON examples in `EVENTS.md` were validated against `LogisticsEventSchema`.
- Review changes in the real repository, not in pasted snippets.
- Mutation testing: a test suite is trusted only if deliberately broken implementations make it fail.
- Every ADR records a decision I explicitly approved.
- Test failure scenarios by hand, not only with automated tests: stopping NATS while the
  Shipment Service was running showed that the service cannot start without NATS and that
  shutdown fails when NATS is down – neither was caught by the tests. The shutdown is fixed
  (ADR-0015); starting without NATS is planned. Since lesson 3.4, outages are covered by
  integration tests with real containers, and I test by hand the acceptance scenarios and the
  steps of the final demo (for example AC-10).