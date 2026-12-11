import { DatabaseUnavailableError } from '@tt/db'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Notification } from '../db/notifications.js'
import { buildApp } from './app.js'

const SHIPMENT_ID = '0d40c8bb-e48f-4311-9223-1a54a7e197e4'

const sent: Notification = {
  notificationId: '7c9e6679-7425-40de-944b-e07fc1f90ae7',
  type: 'SLA_BREACHED',
  status: 'SENT',
  recipientId: 'CUST-42',
  trackingNumber: 'PF-4821093375',
  message: 'Parcel PF-4821093375 missed its delivery deadline of 2026-10-29T16:15:00.000Z.',
  sourceEventId: 'e3b0c442-98fc-4c14-9afb-f4c8996fb924',
  createdAt: new Date('2026-10-29T16:15:05Z'),
  sentAt: new Date('2026-10-29T16:15:05Z'),
}

const pending: Notification = {
  notificationId: '4d36957b-6c2b-47e0-b784-13a9b00c0b67',
  type: 'DELIVERED',
  status: 'PENDING_RECIPIENT',
  recipientId: null,
  trackingNumber: null,
  message: null,
  sourceEventId: '5b3f7d0e-2c1a-4e8b-9f6d-3a2b1c0d9e8f',
  createdAt: new Date('2026-10-29T17:00:00Z'),
  sentAt: null,
}

const getNotifications = vi.fn()
const listQuarantine = vi.fn()
const getMetrics = vi.fn()
const checks = { database: vi.fn(), nats: vi.fn() }
let app: FastifyInstance

beforeEach(async () => {
  vi.resetAllMocks()
  checks.database.mockResolvedValue(undefined)
  checks.nats.mockResolvedValue(undefined)
  app = await buildApp({ getNotifications, listQuarantine, getMetrics, checks, logger: false })
})

afterEach(async () => {
  await app.close()
})

const get = (url: string) => app.inject({ method: 'GET', url })

describe('GET /notifications/:shipmentId (N4)', () => {
  it('200 with the notifications in the given order; times as Date.toISOString()', async () => {
    getNotifications.mockResolvedValue([sent, pending])

    const res = await get(`/notifications/${SHIPMENT_ID.toUpperCase()}`)

    expect(res.statusCode).toBe(200)
    expect(getNotifications).toHaveBeenCalledWith(SHIPMENT_ID)
    expect(res.json()).toEqual({
      shipmentId: SHIPMENT_ID,
      notifications: [
        { ...sent, createdAt: '2026-10-29T16:15:05.000Z', sentAt: '2026-10-29T16:15:05.000Z' },
        { ...pending, createdAt: '2026-10-29T17:00:00.000Z', sentAt: null },
      ],
    })
  })

  it('200 with an empty list for a known shipment without notifications', async () => {
    getNotifications.mockResolvedValue([])

    const res = await get(`/notifications/${SHIPMENT_ID}`)

    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ shipmentId: SHIPMENT_ID, notifications: [] })
  })

  it('404 NOT_FOUND when the service knows nothing about the shipment', async () => {
    getNotifications.mockResolvedValue(null)

    const res = await get(`/notifications/${SHIPMENT_ID}`)

    expect(res.statusCode).toBe(404)
    expect(res.json()).toEqual({ error: { code: 'NOT_FOUND', message: `Shipment ${SHIPMENT_ID} not found.` } })
  })

  it('400 VALIDATION_ERROR for an id that is not a UUID', async () => {
    const res = await get('/notifications/not-a-uuid')

    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('VALIDATION_ERROR')
    expect(getNotifications).not.toHaveBeenCalled()
  })

  it('503 DEPENDENCY_UNAVAILABLE when the database is unavailable; 500 for any other error', async () => {
    getNotifications.mockRejectedValueOnce(new DatabaseUnavailableError({ cause: new Error('ECONNREFUSED') }))
    const unavailable = await get(`/notifications/${SHIPMENT_ID}`)
    expect(unavailable.statusCode).toBe(503)
    expect(unavailable.json().error.code).toBe('DEPENDENCY_UNAVAILABLE')

    getNotifications.mockRejectedValueOnce(new Error('bug'))
    const bug = await get(`/notifications/${SHIPMENT_ID}`)
    expect(bug.statusCode).toBe(500)
    expect(bug.json().error.code).toBe('INTERNAL_ERROR')
  })
})

describe('GET /quarantine', () => {
  it('lists the messages with the raw message as text; default limit 50', async () => {
    listQuarantine.mockResolvedValue([
      {
        id: 1,
        reason: 'INVALID',
        subject: 'logistics.sla.breached.v1',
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
    expect(res.json().messages).toEqual([
      expect.objectContaining({ reason: 'INVALID', rawMessage: '{oops', detectedAt: '2026-10-29T16:00:00.000Z' }),
    ])
  })

  it('400 for an unknown reason or a limit out of range; 503 when the database is unavailable', async () => {
    expect((await get('/quarantine?reason=OTHER')).statusCode).toBe(400)
    expect((await get('/quarantine?limit=201')).statusCode).toBe(400)
    listQuarantine.mockRejectedValue(new DatabaseUnavailableError({ cause: new Error('ECONNREFUSED') }))
    expect((await get('/quarantine')).statusCode).toBe(503)
  })
})

describe('GET /metrics', () => {
  it('returns the consumer and the notification counts', async () => {
    const metrics = {
      consumer: { name: 'notification', pending: 3, ackPending: 1, redelivered: 0 },
      notifications: { sent: 9, pendingRecipient: 1 },
    }
    getMetrics.mockResolvedValue(metrics)

    const res = await get('/metrics')

    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual(metrics)
  })

  it('answers 200 with nulls when neither NATS nor the database answers', async () => {
    getMetrics.mockResolvedValue({ consumer: null, notifications: null })

    const res = await get('/metrics')

    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ consumer: null, notifications: null })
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
