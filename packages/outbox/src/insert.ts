import { subjectForEvent, type LogisticsEvent } from '@tt/contracts'
import type pg from 'pg'

type Queryable = Pick<pg.Pool | pg.PoolClient, 'query'>

/**
 * Writes an event to the service's `outbox` table. Call it in the transaction
 * that changes the data the event describes (ADR-0009). The table is created
 * by each service's own migration: event_id uuid PRIMARY KEY, subject text,
 * payload jsonb, created_at timestamptz DEFAULT now(), published_at timestamptz NULL.
 */
export async function insertOutboxEvent(db: Queryable, event: LogisticsEvent): Promise<void> {
  await db.query(`INSERT INTO outbox (event_id, subject, payload) VALUES ($1, $2, $3)`, [
    event.eventId,
    subjectForEvent(event),
    JSON.stringify(event),
  ])
}
