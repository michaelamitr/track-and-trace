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

const TABLES = ['outbox', 'quarantined_events', 'sla_incidents', 'sla_shipments']
const T = '2026-10-29T16:00:00Z'

let postgres: TestPostgres
let ownerUrl: string
let service: pg.Client

const run = (direction: 'up' | 'down') =>
  runMigrations({ databaseUrl: ownerUrl, dir: MIGRATIONS_DIR, direction, log: () => {} })

beforeAll(async () => {
  postgres = await startPostgres()
  ownerUrl = postgres.url('sla_owner', 'sla_db')
  await run('up')
  service = new pg.Client({ connectionString: postgres.url('sla_service', 'sla_db') })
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
  await insert('sla_shipments', { shipment_id: id, expected_delivery_at: T, effective_deadline: T, ...overrides })
  return id
}

function incident(shipmentId: string, overrides: Record<string, unknown> = {}) {
  return insert('sla_incidents', {
    incident_id: randomUUID(),
    shipment_id: shipmentId,
    reason: 'NOT_DELIVERED_IN_TIME',
    expected_delivery_at: T,
    effective_deadline: T,
    detected_at: T,
    status: 'OPEN',
    ...overrides,
  })
}

describe('SLA migrations', () => {
  it('create the tables, which the service role can use but not change', async () => {
    expect(await tables()).toEqual(TABLES)
    await expect(service.query('ALTER TABLE outbox ADD COLUMN x int')).rejects.toMatchObject({ code: INSUFFICIENT_PRIVILEGE })
    await expect(service.query('CREATE TABLE x (id int)')).rejects.toMatchObject({ code: INSUFFICIENT_PRIVILEGE })
  })

  it('allow at most one incident per shipment', async () => {
    const id = await shipment()
    await incident(id)
    await expect(incident(id)).rejects.toMatchObject({ code: UNIQUE_VIOLATION })
  })

  it('reject an incident of an unknown shipment', async () => {
    await expect(incident(randomUUID())).rejects.toMatchObject({ code: FOREIGN_KEY_VIOLATION })
  })

  it.each([
    ['an unknown reason', { reason: 'LOST' }],
    ['an unknown status', { status: 'CLOSED' }],
    ['RESOLVED without resolved_at and resolution', { status: 'RESOLVED' }],
    ['OPEN with a resolution', { resolution: 'DELIVERED_ON_TIME_LATE_DATA', resolved_at: T }],
    ['DELIVERED_LATE without delivered_at', { reason: 'DELIVERED_LATE' }],
  ])('reject an incident with %s', async (_name, overrides) => {
    const id = await shipment()
    await expect(incident(id, overrides)).rejects.toMatchObject({ code: CHECK_VIOLATION })
  })

  it.each([
    ['a deadline without expected_delivery_at', { expected_delivery_at: null }],
    ['a deadline before expected_delivery_at', { effective_deadline: '2026-10-29T15:00:00Z' }],
    ['delivered_at without delivered_event_id', { delivered_at: T }],
  ])('reject a shipment with %s', async (_name, overrides) => {
    await expect(shipment(overrides)).rejects.toMatchObject({ code: CHECK_VIOLATION })
  })

  it('accept a shipment known only by its delivery', async () => {
    await expect(
      shipment({ expected_delivery_at: null, effective_deadline: null, delivered_at: T, delivered_event_id: randomUUID() }),
    ).resolves.toBeDefined()
  })

  it('can be rolled back completely and applied again', async () => {
    for (let i = 0; i < TABLES.length; i++) await run('down')
    expect(await tables()).toEqual([])
    await run('up')
    expect(await tables()).toEqual(TABLES)
  })
})
