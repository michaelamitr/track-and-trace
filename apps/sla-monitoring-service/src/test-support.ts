// Integration-test helpers only.
import type { LogisticsEvent } from '@tt/contracts'
import { createPool, runMigrations } from '@tt/db'
import { startPostgres, type TestPostgres } from '@tt/db/testing'
import { LOGISTICS_STREAM, publishEvent, type ConsumerTiming } from '@tt/messaging'
import { streamMessages, type TestNats } from '@tt/messaging/testing'
import pg from 'pg'
import { pino } from 'pino'
import { expect, vi } from 'vitest'
import type { Clock } from './clock.js'
import { MIGRATIONS_DIR } from './db/migrations.js'

export type TestDatabase = {
  /** URL of sla_db for sla_owner (migrations). */
  ownerUrl: string
  /** URL of sla_db for sla_service (data only). */
  serviceUrl: string
  /** The runtime pool, connected as sla_service. */
  pool: pg.Pool
  /** Connected as sla_owner, for setup that the service role cannot do. */
  owner: pg.Pool
  /** The server; stopServer() and startServer() need `restartable`. */
  postgres: TestPostgres
  stop(): Promise<void>
}

/** A fresh Postgres with all migrations run as sla_owner (as `pnpm db:migrate` does). */
export async function startTestDatabase(options: { restartable?: boolean } = {}): Promise<TestDatabase> {
  const postgres = await startPostgres(options)
  const ownerUrl = postgres.url('sla_owner', 'sla_db')
  const serviceUrl = postgres.url('sla_service', 'sla_db')
  await runMigrations({ databaseUrl: ownerUrl, dir: MIGRATIONS_DIR, direction: 'up', log: () => {} })
  const pool = createPool(serviceUrl)
  const owner = new pg.Pool({ connectionString: ownerUrl })
  // As in createPool: without a listener stopServer() would crash the test process.
  owner.on('error', () => {})
  return {
    ownerUrl,
    serviceUrl,
    pool,
    owner,
    postgres,
    async stop() {
      await pool.end()
      await owner.end()
      await postgres.stop()
    },
  }
}

/** Short delays of the failure handling (ADR-0015), so a nak'ed message returns quickly in a test. */
export const TEST_TIMING: ConsumerTiming = {
  retryBaseMs: 100,
  retryMaxMs: 400,
  nakDelaysMs: [300, 300, 300, 300],
  workingIntervalMs: 1_000,
  fetchExpiresMs: 1_000,
}

export async function clearTables(owner: pg.Pool): Promise<void> {
  await owner.query('TRUNCATE sla_incidents, sla_shipments, quarantined_events, outbox')
}

/** A clock that only moves when the test says so (assignment 9.2). */
export function fakeClock(start: string): Clock & { set(time: string): void; advance(ms: number): void } {
  let now = new Date(start)
  return {
    now: () => new Date(now),
    set: (time) => {
      now = new Date(time)
    },
    advance: (ms) => {
      now = new Date(now.getTime() + ms)
    },
  }
}

/** Publishes in the given order; every copy is stored (like Scan Ingestion). */
export async function publish(nats: TestNats, ...events: LogisticsEvent[]): Promise<void> {
  for (const event of events) await publishEvent(nats.js, event, { deduplicate: false })
}

/** Waits until every message for the consumer is acked. */
export async function waitUntilAcked(nats: TestNats): Promise<void> {
  await vi.waitFor(
    async () => {
      const info = await nats.jsm.consumers.info(LOGISTICS_STREAM.name, 'sla-monitoring')
      expect(info.num_pending).toBe(0)
      expect(info.num_ack_pending).toBe(0)
    },
    { timeout: 10_000, interval: 50 },
  )
}

/** The sla.breached messages in the stream, oldest first. */
export async function breachedMessages(nats: TestNats) {
  return (await streamMessages(nats.jsm)).filter((message) => message.subject === 'logistics.sla.breached.v1')
}

export async function incidentRows(pool: pg.Pool) {
  return (await pool.query('SELECT * FROM sla_incidents ORDER BY shipment_id')).rows
}

export async function outboxRows(pool: pg.Pool) {
  return (await pool.query('SELECT event_id, subject, payload, published_at FROM outbox ORDER BY created_at, event_id')).rows
}

export async function quarantinedEvents(pool: pg.Pool) {
  return (await pool.query('SELECT * FROM quarantined_events ORDER BY id')).rows
}

export type LogLine = Record<string, unknown>

/** A real logger like the one in main.ts whose JSON lines are collected. */
export function memoryLog() {
  const lines: LogLine[] = []
  const log = pino(
    { base: { service: 'sla-monitoring' }, level: 'debug' },
    { write: (line: string) => lines.push(JSON.parse(line)) },
  )
  return { log, lines }
}
