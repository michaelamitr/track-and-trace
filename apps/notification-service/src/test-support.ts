// Integration-test helpers only.
import type { LogisticsEvent } from '@tt/contracts'
import { createPool, runMigrations } from '@tt/db'
import { startPostgres, type TestPostgres } from '@tt/db/testing'
import { LOGISTICS_STREAM, publishEvent, type ConsumerTiming } from '@tt/messaging'
import type { TestNats } from '@tt/messaging/testing'
import pg from 'pg'
import { pino } from 'pino'
import { expect, vi } from 'vitest'
import type { Clock } from './clock.js'
import { MIGRATIONS_DIR } from './db/migrations.js'

export type TestDatabase = {
  /** URL of notification_db for notification_owner (migrations). */
  ownerUrl: string
  /** URL of notification_db for notification_service (data only). */
  serviceUrl: string
  /** The runtime pool, connected as notification_service. */
  pool: pg.Pool
  /** Connected as notification_owner, for setup that the service role cannot do. */
  owner: pg.Pool
  /** The server; stopServer() and startServer() need `restartable`. */
  postgres: TestPostgres
  stop(): Promise<void>
}

/** A fresh Postgres with all migrations run as notification_owner (as `pnpm db:migrate` does). */
export async function startTestDatabase(options: { restartable?: boolean } = {}): Promise<TestDatabase> {
  const postgres = await startPostgres(options)
  const ownerUrl = postgres.url('notification_owner', 'notification_db')
  const serviceUrl = postgres.url('notification_service', 'notification_db')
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
  await owner.query('TRUNCATE notifications, notification_shipments, quarantined_events')
}

export function fakeClock(start: string): Clock & { set(time: string): void } {
  let now = new Date(start)
  return {
    now: () => new Date(now),
    set: (time) => {
      now = new Date(time)
    },
  }
}

/** Publishes in the given order; every copy is stored (like Scan Ingestion). */
export async function publish(nats: TestNats, ...events: LogisticsEvent[]): Promise<void> {
  for (const event of events) await publishEvent(nats.js, event, { deduplicate: false })
}

/** Waits until every message for the consumer is acked. */
export async function waitUntilAcked(nats: TestNats, consumer = 'notification'): Promise<void> {
  await vi.waitFor(
    async () => {
      const info = await nats.jsm.consumers.info(LOGISTICS_STREAM.name, consumer)
      expect(info.num_pending).toBe(0)
      expect(info.num_ack_pending).toBe(0)
    },
    { timeout: 10_000, interval: 50 },
  )
}

export async function notificationRows(pool: pg.Pool) {
  return (await pool.query('SELECT * FROM notifications ORDER BY shipment_id, type')).rows
}

export async function shipmentRows(pool: pg.Pool) {
  return (await pool.query('SELECT * FROM notification_shipments ORDER BY shipment_id')).rows
}

export async function quarantinedEvents(pool: pg.Pool) {
  return (await pool.query('SELECT * FROM quarantined_events ORDER BY id')).rows
}

export type LogLine = Record<string, unknown>

/** A real logger like the one in main.ts whose JSON lines are collected. */
export function memoryLog() {
  const lines: LogLine[] = []
  const log = pino(
    { base: { service: 'notification' }, level: 'debug' },
    { write: (line: string) => lines.push(JSON.parse(line)) },
  )
  return { log, lines, sent: () => lines.filter((line) => line.msg === 'notification sent') }
}

/** A database error that the consumer treats as transient: the server ended the connection. */
export function adminShutdown(): Error {
  return Object.assign(new Error('terminating connection due to administrator command'), { code: '57P01' })
}

type QueryHook = (text: string) => Promise<void> | void

/**
 * The pool as the service uses it (withTransaction calls only connect()), but
 * every client query passes `hook` first: a test can pause a transaction at a
 * statement, or make a statement fail. A hook that throws fails the query
 * without running it.
 */
export function hookedPool(pool: pg.Pool, hook: QueryHook): pg.Pool {
  return new Proxy(pool, {
    get(target, prop, receiver) {
      if (prop !== 'connect') return Reflect.get(target, prop, receiver)
      return async () => {
        const client = await target.connect()
        return new Proxy(client, {
          get(clientTarget, clientProp) {
            const value = Reflect.get(clientTarget, clientProp, clientTarget)
            if (clientProp === 'query') {
              return async (text: string, ...args: unknown[]) => {
                await hook(text)
                return (clientTarget.query as (...a: unknown[]) => unknown)(text, ...args)
              }
            }
            return typeof value === 'function' ? value.bind(clientTarget) : value
          },
        })
      }
    },
  })
}
