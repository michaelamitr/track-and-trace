import { DatabaseUnavailableError } from '@tt/db'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SlaState } from '../db/sla-state.js'
import { buildApp } from './app.js'

const SHIPMENT_ID = '0d40c8bb-e48f-4311-9223-1a54a7e197e4'
const INCIDENT_ID = '7c9e6679-7425-40de-944b-e07fc1f90ae7'

const registeredOnly: SlaState = {
  shipment: {
    shipmentId: SHIPMENT_ID,
    expectedDeliveryAt: new Date('2026-10-29T16:00:00Z'),
    effectiveDeadline: new Date('2026-10-29T16:15:00Z'),
    deliveredAt: null,
    deliveredEventId: null,
  },
  incident: null,
}

function withDelivery(time: string): SlaState {
  return {
    ...registeredOnly,
    shipment: { ...registeredOnly.shipment, deliveredAt: new Date(time), deliveredEventId: '4d36957b-6c2b-47e0-b784-13a9b00c0b67' },
  }
}

const openIncident = {
  incidentId: INCIDENT_ID,
  shipmentId: SHIPMENT_ID,
  reason: 'NOT_DELIVERED_IN_TIME' as const,
  expectedDeliveryAt: new Date('2026-10-29T16:00:00Z'),
  effectiveDeadline: new Date('2026-10-29T16:15:00Z'),
  deliveredAt: null,
  detectedAt: new Date('2026-10-29T16:15:10.204Z'),
  status: 'OPEN' as const,
  resolvedAt: null,
  resolution: null,
}

const getSla = vi.fn()
const listQuarantine = vi.fn()
const getMetrics = vi.fn()
const checks = { database: vi.fn(), nats: vi.fn() }
let app: FastifyInstance

beforeEach(async () => {
  vi.resetAllMocks()
  checks.database.mockResolvedValue(undefined)
  checks.nats.mockResolvedValue(undefined)
  app = await buildApp({ getSla, listQuarantine, getMetrics, checks, logger: false })
})

afterEach(async () => {
  await app.close()
})

const get = (url: string) => app.inject({ method: 'GET', url })

describe('GET /sla/:shipmentId', () => {
  it('PENDING: registered, no delivery, no incident; times as Date.toISOString()', async () => {
    getSla.mockResolvedValue(registeredOnly)

    const res = await get(`/sla/${SHIPMENT_ID.toUpperCase()}`)

    expect(res.statusCode).toBe(200)
    expect(getSla).toHaveBeenCalledWith(SHIPMENT_ID)
    expect(res.json()).toEqual({
      shipmentId: SHIPMENT_ID,
      status: 'PENDING',
      expectedDeliveryAt: '2026-10-29T16:00:00.000Z',
      effectiveDeadline: '2026-10-29T16:15:00.000Z',
      deliveredAt: null,
      incident: null,
    })
  })

  it('MET: delivered on time, no incident', async () => {
    getSla.mockResolvedValue(withDelivery('2026-10-29T15:00:00Z'))

    expect((await get(`/sla/${SHIPMENT_ID}`)).json()).toMatchObject({
      status: 'MET',
      deliveredAt: '2026-10-29T15:00:00.000Z',
      incident: null,
    })
  })

  it('BREACHED: an OPEN incident', async () => {
    getSla.mockResolvedValue({ ...registeredOnly, incident: openIncident })

    expect((await get(`/sla/${SHIPMENT_ID}`)).json()).toMatchObject({
      status: 'BREACHED',
      incident: {
        incidentId: INCIDENT_ID,
        reason: 'NOT_DELIVERED_IN_TIME',
        status: 'OPEN',
        detectedAt: '2026-10-29T16:15:10.204Z',
        resolvedAt: null,
        resolution: null,
      },
    })
  })

  it('RESOLVED: a RESOLVED incident', async () => {
    getSla.mockResolvedValue({
      ...withDelivery('2026-10-29T16:14:00Z'),
      incident: {
        ...openIncident,
        deliveredAt: new Date('2026-10-29T16:14:00Z'),
        status: 'RESOLVED',
        resolvedAt: new Date('2026-10-29T16:20:00Z'),
        resolution: 'DELIVERED_ON_TIME_LATE_DATA',
      },
    })

    expect((await get(`/sla/${SHIPMENT_ID}`)).json()).toMatchObject({
      status: 'RESOLVED',
      incident: { status: 'RESOLVED', resolvedAt: '2026-10-29T16:20:00.000Z', resolution: 'DELIVERED_ON_TIME_LATE_DATA' },
    })
  })

  it('404 NOT_FOUND for an unknown or not yet registered shipment', async () => {
    getSla.mockResolvedValue(null)

    const res = await get(`/sla/${SHIPMENT_ID}`)

    expect(res.statusCode).toBe(404)
    expect(res.json()).toEqual({ error: { code: 'NOT_FOUND', message: `Shipment ${SHIPMENT_ID} not found.` } })
  })

  it('400 VALIDATION_ERROR for an id that is not a UUID', async () => {
    const res = await get('/sla/not-a-uuid')

    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('VALIDATION_ERROR')
    expect(getSla).not.toHaveBeenCalled()
  })

  it('503 DEPENDENCY_UNAVAILABLE when the database is unavailable', async () => {
    getSla.mockRejectedValue(new DatabaseUnavailableError({ cause: new Error('ECONNREFUSED') }))

    const res = await get(`/sla/${SHIPMENT_ID}`)

    expect(res.statusCode).toBe(503)
    expect(res.json().error.code).toBe('DEPENDENCY_UNAVAILABLE')
  })

  it('500 INTERNAL_ERROR for any other error', async () => {
    getSla.mockRejectedValue(new Error('bug'))

    const res = await get(`/sla/${SHIPMENT_ID}`)

    expect(res.statusCode).toBe(500)
    expect(res.json().error.code).toBe('INTERNAL_ERROR')
  })
})

describe('GET /quarantine', () => {
  it('lists the messages with the raw message as text; default limit 50', async () => {
    listQuarantine.mockResolvedValue([
      {
        id: 1,
        reason: 'INVALID',
        subject: 'logistics.parcel.delivered.v1',
        streamSequence: 7,
        eventId: null,
        shipmentId: null,
        details: 'Not JSON',
        rawMessage: Buffer.from('{oops'),
        detectedAt: new Date('2026-10-29T16:00:00Z'),
      },
    ])

    const res = await get('/quarantine')

    expect(res.statusCode).toBe(200)
    expect(listQuarantine).toHaveBeenCalledWith({ limit: 50 })
    expect(res.json()).toEqual({
      messages: [
        {
          id: 1,
          reason: 'INVALID',
          subject: 'logistics.parcel.delivered.v1',
          streamSequence: 7,
          eventId: null,
          shipmentId: null,
          details: 'Not JSON',
          rawMessage: '{oops',
          detectedAt: '2026-10-29T16:00:00.000Z',
        },
      ],
    })
  })

  it('400 for an unknown reason or a limit out of range', async () => {
    expect((await get('/quarantine?reason=OTHER')).statusCode).toBe(400)
    expect((await get('/quarantine?limit=201')).statusCode).toBe(400)
  })

  it('503 when the database is unavailable', async () => {
    listQuarantine.mockRejectedValue(new DatabaseUnavailableError({ cause: new Error('ECONNREFUSED') }))

    expect((await get('/quarantine')).statusCode).toBe(503)
  })
})

describe('GET /metrics', () => {
  it('returns the consumer and the incident counts', async () => {
    const metrics = {
      consumer: { name: 'sla-monitoring', pending: 3, ackPending: 1, redelivered: 0 },
      incidents: { open: 2, resolved: 1 },
    }
    getMetrics.mockResolvedValue(metrics)

    const res = await get('/metrics')

    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual(metrics)
  })

  it('answers 200 with nulls when neither NATS nor the database answers', async () => {
    getMetrics.mockResolvedValue({ consumer: null, incidents: null })

    const res = await get('/metrics')

    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ consumer: null, incidents: null })
  })
})

describe('health', () => {
  it('is ready without NATS; not ready without the database', async () => {
    checks.nats.mockRejectedValue(new Error('Not connected to NATS yet.'))
    const ready = await get('/health/ready')
    expect(ready.statusCode).toBe(200)
    expect(ready.json()).toEqual({ status: 'ready', checks: { database: 'ok', nats: 'failed' } })

    checks.database.mockRejectedValue(new Error('down'))
    const notReady = await get('/health/ready')
    expect(notReady.statusCode).toBe(503)
    expect(notReady.json()).toEqual({ status: 'not_ready', checks: { database: 'failed', nats: 'failed' } })
  })
})
