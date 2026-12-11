import { randomUUID } from 'node:crypto'
import { runMigrations } from '@tt/db'
import { startPostgres, type TestPostgres } from '@tt/db/testing'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MIGRATIONS_DIR } from './migrations.js'

const UNIQUE_VIOLATION = '23505'
const CHECK_VIOLATION = '23514'
const FOREIGN_KEY_VIOLATION = '23503'
const INSUFFICIENT_PRIVILEGE = '42501'

const TABLES = ['notification_shipments', 'notifications', 'quarantined_events']
const T = '2026-10-29T16:00:00Z'

let postgres: TestPostgres
let ownerUrl: string
let service: pg.Client

const run = (direction: 'up' | 'down') =>
  runMigrations({ databaseUrl: ownerUrl, dir: MIGRATIONS_DIR, direction, log: () => {} })

beforeAll(async () => {
  postgres = await startPostgres()
  ownerUrl = postgres.url('notification_owner', 'notification_db')
  await run('up')
  service = new pg.Client({ connectionString: postgres.url('notification_service', 'notification_db') })
  await service.connect()
})

afterAll(async () => {
  await service?.end()
  await postgres?.stop()
})

async function tables(): Promise<string[]> {
  const { rows } = await service.query<{ tablename: string }>(
    "SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'pgmigrations' ORDER BY tablename",
  )
  return rows.map((row) => row.tablename)
}

function insert(table: string, row: Record<string, unknown>) {
  const columns = Object.keys(row)
  return service.query(
    `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map((_c, i) => `$${i + 1}`).join(', ')})`,
    Object.values(row),
  )
}

async function shipment(overrides: Record<string, unknown> = {}): Promise<string> {
  const id = randomUUID()
  await insert('notification_shipments', { shipment_id: id, recipient_id: 'CUST-42', tracking_number: 'PF-1', ...overrides })
  return id
}

const SENT = { status: 'SENT', recipient_id: 'CUST-42', tracking_number: 'PF-1', message: 'Parcel PF-1 was delivered.', sent_at: T }

function notification(shipmentId: string, overrides: Record<string, unknown> = {}) {
  return insert('notifications', {
    notification_id: randomUUID(),
    shipment_id: shipmentId,
    type: 'DELIVERED',
    source_event_id: randomUUID(),
    created_at: T,
    ...SENT,
    ...overrides,
  })
}

describe('Notification migrations', () => {
  it('create the tables, which the service role can use but not change', async () => {
    expect(await tables()).toEqual(TABLES)
    await expect(service.query('ALTER TABLE notifications ADD COLUMN x int')).rejects.toMatchObject({ code: INSUFFICIENT_PRIVILEGE })
    await expect(service.query('CREATE TABLE x (id int)')).rejects.toMatchObject({ code: INSUFFICIENT_PRIVILEGE })
  })

  it('allow at most one notification per shipment and type (N1), whatever its source event', async () => {
    const id = await shipment()
    await notification(id)
    await expect(notification(id)).rejects.toMatchObject({ code: UNIQUE_VIOLATION })
    await expect(notification(id, { type: 'SLA_BREACHED', effective_deadline: T })).resolves.toBeDefined()
  })

  it('reject a notification of an unknown shipment', async () => {
    await expect(notification(randomUUID())).rejects.toMatchObject({ code: FOREIGN_KEY_VIOLATION })
  })

  it('accept a pending notification without recipient, tracking number, message and sent_at', async () => {
    const id = await shipment({ recipient_id: null, tracking_number: null })
    await expect(
      notification(id, { status: 'PENDING_RECIPIENT', recipient_id: null, tracking_number: null, message: null, sent_at: null }),
    ).resolves.toBeDefined()
  })

  it.each([
    ['an unknown type', { type: 'LOST' }],
    ['an unknown status', { status: 'FAILED' }],
    ['SENT without a message', { message: null }],
    ['SENT without sent_at', { sent_at: null }],
    ['PENDING_RECIPIENT with a recipient', { status: 'PENDING_RECIPIENT', message: null, sent_at: null, tracking_number: null }],
    ['SLA_BREACHED without effective_deadline', { type: 'SLA_BREACHED' }],
    ['DELIVERED with effective_deadline', { effective_deadline: T }],
  ])('reject a notification with %s', async (_name, overrides) => {
    const id = await shipment()
    await expect(notification(id, overrides)).rejects.toMatchObject({ code: CHECK_VIOLATION })
  })

  it('reject a shipment with a recipient but no tracking number', async () => {
    await expect(shipment({ tracking_number: null })).rejects.toMatchObject({ code: CHECK_VIOLATION })
  })

  it('can be rolled back completely and applied again', async () => {
    for (let i = 0; i < TABLES.length; i++) await run('down')
    expect(await tables()).toEqual([])
    await run('up')
    expect(await tables()).toEqual(TABLES)
  })
})
