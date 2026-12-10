// Test helpers only.
import { randomUUID } from 'node:crypto'
import type { JetStreamClient } from '@nats-io/jetstream'
import type { LogisticsEvent } from '@tt/contracts'
import { createPool } from '@tt/db'
import { startPostgres, type TestPostgres } from '@tt/db/testing'
import type pg from 'pg'
import type { RelayLogger } from './relay.js'

/**
 * The table a service creates in its own migration (ADR-0009); the package has
 * none. Created here in the test database, as Shipment's and SLA's migrations do.
 */
export const OUTBOX_DDL = `
  CREATE TABLE outbox (
    event_id     uuid        PRIMARY KEY,
    subject      text        NOT NULL,
    payload      jsonb       NOT NULL,
    created_at   timestamptz NOT NULL DEFAULT now(),
    published_at timestamptz NULL
  );
  CREATE INDEX outbox_unpublished_created_at_idx ON outbox (created_at) WHERE published_at IS NULL;`

export type TestDatabase = { pool: pg.Pool; postgres: TestPostgres; stop(): Promise<void> }

/** A fresh Postgres with an outbox table in the database "postgres". */
export async function startTestDatabase(): Promise<TestDatabase> {
  const postgres = await startPostgres()
  const pool = createPool(postgres.url('postgres', 'postgres'))
  await pool.query(OUTBOX_DDL)
  return {
    pool,
    postgres,
    async stop() {
      await pool.end()
      await postgres.stop()
    },
  }
}

export function sampleEvent(): LogisticsEvent {
  const shipmentId = randomUUID()
  const at = new Date().toISOString()
  return {
    eventId: randomUUID(),
    eventType: 'shipment.registered',
    eventVersion: 1,
    shipmentId,
    occurredAt: at,
    receivedAt: at,
    correlationId: shipmentId,
    causationId: null,
    producer: 'shipment',
    data: {
      trackingNumber: 'PF-0000000001',
      originFacilityId: 'PRG-HUB-01',
      destination: 'Brno',
      recipientId: 'cust-1',
      expectedDeliveryAt: '2026-11-11T16:00:00Z',
    },
  }
}

/** Counts publishes per msgID; `before` runs before and `after` after the real publish. */
export function countingJetStream(
  js: JetStreamClient,
  options: { before?: (msgID: string) => Promise<void>; after?: (msgID: string) => Promise<void> } = {},
) {
  const counts = new Map<string, number>()
  const client = new Proxy(js, {
    get(target, prop, receiver) {
      if (prop !== 'publish') return Reflect.get(target, prop, receiver)
      return async (...args: Parameters<JetStreamClient['publish']>) => {
        const msgID = args[2]?.msgID ?? '(none)'
        counts.set(msgID, (counts.get(msgID) ?? 0) + 1)
        if (options.before) await options.before(msgID)
        const ack = await target.publish(...args)
        if (options.after) await options.after(msgID)
        return ack
      }
    },
  })
  return { js: client, counts }
}

export const quietLog: RelayLogger = { debug() {}, info() {}, warn() {}, error() {} }
