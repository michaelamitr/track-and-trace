// A small in-process stand-in for the five services, for the tests only. One server answers
// all routes, so all five URLs point at it. It records every request and keeps a simplified
// Tracking read model: R1 deduplication by eventId, R2 order by occurredAt, R4/R5 delivery; a
// simplified SLA Monitoring: the incident is opened when GET /sla is read after the deadline; and a
// simplified Notification: one SENT notification per type, SLA_BREACHED for an incident and
// DELIVERED for a delivery.

import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { randomUUID } from 'node:crypto'

export type RecordedRequest = { method: string; path: string; body: any }

export type StubOptions = {
  /** Clock for the registration time; tests share it with the simulator. */
  now: () => number
  /** Answers for the first POST /scans requests, in order: a status, or 'drop' (socket closed). */
  scanResponses?: (number | 'drop')[]
  /** GET /health/ready answers 503 this many times before 200. */
  notReadyTimes?: number
  /** GET /tracking/:id answers 404 for a shipment this many times (eventual consistency). */
  trackingLag?: number
  /** Scan types Tracking "never processes". */
  ignoreScanTypes?: string[]
  /** The containers' clock ahead of the simulator's by this much (registration time). */
  serverClockAheadMs?: number
  /** SLA_GRACE_PERIOD of the stub's SLA Monitoring (default 10 s). */
  slaGraceMs?: number
}

type StoredScan = { eventId: string; type: string; occurredAt: string; facilityId: string }
type StoredShipment = {
  trackingNumber: string
  registeredAt: string
  expectedDeliveryAt: string
  reads: number
  scans: Map<string, StoredScan>
  incident: { reason: string } | null
}

const STATUS_BY_TYPE: Record<string, string> = {
  ACCEPTED: 'ACCEPTED',
  ARRIVED_AT_HUB: 'AT_HUB',
  OUT_FOR_DELIVERY: 'OUT_FOR_DELIVERY',
  DELIVERED: 'DELIVERED',
}

export type Stub = {
  url: string
  requests: RecordedRequest[]
  scanRequests(): any[]
  close(): Promise<void>
}

async function readBody(req: IncomingMessage): Promise<any> {
  let text = ''
  for await (const chunk of req) text += chunk
  return text === '' ? undefined : JSON.parse(text)
}

function project(shipment: StoredShipment) {
  const events = [
    { status: 'REGISTERED', occurredAt: shipment.registeredAt, facilityId: null as string | null },
    ...[...shipment.scans.values()].map((scan) => ({
      status: STATUS_BY_TYPE[scan.type] ?? '?',
      occurredAt: new Date(scan.occurredAt).toISOString(),
      facilityId: scan.facilityId as string | null,
    })),
  ].sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt))
  const delivered = events.find((event) => event.status === 'DELIVERED')
  const history = events.map((event) => ({
    ...event,
    isAnomaly: delivered !== undefined && Date.parse(event.occurredAt) > Date.parse(delivered.occurredAt),
  }))
  const determining = delivered ?? events.at(-1)!
  return { status: determining.status, lastLocation: determining.facilityId, history }
}

function slaOf(shipmentId: string, shipment: StoredShipment, options: StubOptions) {
  const deadline = Date.parse(shipment.expectedDeliveryAt) + (options.slaGraceMs ?? 10_000)
  const deliveries = [...shipment.scans.values()].filter((scan) => scan.type === 'DELIVERED').map((scan) => Date.parse(scan.occurredAt))
  const deliveredAt = deliveries.length > 0 ? Math.min(...deliveries) : null
  if (!shipment.incident) {
    if (deliveredAt !== null && deliveredAt > deadline) shipment.incident = { reason: 'DELIVERED_LATE' }
    if (deliveredAt === null && options.now() > deadline) shipment.incident = { reason: 'NOT_DELIVERED_IN_TIME' }
  }
  const onTime = deliveredAt !== null && deliveredAt <= deadline
  const status = shipment.incident ? (onTime ? 'RESOLVED' : 'BREACHED') : onTime ? 'MET' : 'PENDING'
  return {
    shipmentId,
    status,
    expectedDeliveryAt: new Date(shipment.expectedDeliveryAt).toISOString(),
    effectiveDeadline: new Date(deadline).toISOString(),
    deliveredAt: deliveredAt === null ? null : new Date(deliveredAt).toISOString(),
    incident: shipment.incident,
  }
}

export async function startStub(options: StubOptions): Promise<Stub> {
  const requests: RecordedRequest[] = []
  const shipments = new Map<string, StoredShipment>()
  const scanResponses = [...(options.scanResponses ?? [])]
  let notReady = options.notReadyTimes ?? 0

  const server: Server = createServer(async (req, res) => {
    const path = req.url ?? ''
    const body = await readBody(req)
    requests.push({ method: req.method ?? '', path, body })
    const reply = (status: number, payload: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(payload))
    }

    if (req.method === 'GET' && path === '/health/ready') {
      if (notReady > 0) {
        notReady--
        return reply(503, { status: 'not_ready' })
      }
      return reply(200, { status: 'ready' })
    }

    if (req.method === 'POST' && path === '/shipments') {
      const shipmentId = randomUUID()
      const trackingNumber = `PF-${String(shipments.size + 1).padStart(10, '0')}`
      shipments.set(shipmentId, {
        trackingNumber,
        registeredAt: new Date(options.now() + (options.serverClockAheadMs ?? 0)).toISOString(),
        expectedDeliveryAt: body.expectedDeliveryAt,
        reads: 0,
        scans: new Map(),
        incident: null,
      })
      return reply(201, { shipmentId, trackingNumber, ...body })
    }

    if (req.method === 'POST' && path === '/scans') {
      const planned = scanResponses.shift()
      if (planned === 'drop') {
        req.socket.destroy()
        return
      }
      if (planned !== undefined && planned !== 202) {
        return reply(planned, { error: { code: 'DEPENDENCY_UNAVAILABLE', message: 'stub' } })
      }
      const shipment = shipments.get(body.shipmentId)
      if (shipment && !(options.ignoreScanTypes ?? []).includes(body.type)) {
        // R1: the first copy of an eventId is kept.
        if (!shipment.scans.has(body.eventId)) shipment.scans.set(body.eventId, body)
      }
      return reply(202, { eventId: body.eventId })
    }

    const slaMatch = /^\/sla\/([^/]+)$/.exec(path)
    if (req.method === 'GET' && slaMatch) {
      const shipment = shipments.get(slaMatch[1]!)
      if (!shipment) return reply(404, { error: { code: 'NOT_FOUND' } })
      return reply(200, slaOf(slaMatch[1]!, shipment, options))
    }

    const notificationsMatch = /^\/notifications\/([^/]+)$/.exec(path)
    if (req.method === 'GET' && notificationsMatch) {
      const shipmentId = notificationsMatch[1]!
      const shipment = shipments.get(shipmentId)
      if (!shipment) return reply(404, { error: { code: 'NOT_FOUND' } })
      const sla = slaOf(shipmentId, shipment, options)
      const types = [...(sla.incident ? ['SLA_BREACHED'] : []), ...(sla.deliveredAt ? ['DELIVERED'] : [])]
      return reply(200, { shipmentId, notifications: types.map((type) => ({ type, status: 'SENT' })) })
    }

    const match = /^\/tracking\/([^/]+)(\/history|\/anomalies)?$/.exec(path)
    if (req.method === 'GET' && match) {
      const shipment = shipments.get(match[1]!)
      if (!shipment) return reply(404, { error: { code: 'NOT_FOUND' } })
      if (match[2] === undefined) {
        shipment.reads++
        if (shipment.reads <= (options.trackingLag ?? 0)) return reply(404, { error: { code: 'NOT_FOUND' } })
      }
      const projection = project(shipment)
      if (match[2] === '/history') return reply(200, { events: projection.history })
      if (match[2] === '/anomalies') {
        return reply(200, { afterDelivery: projection.history.filter((e) => e.isAnomaly), conflicts: [] })
      }
      return reply(200, { status: projection.status, lastLocation: projection.lastLocation })
    }

    reply(404, { error: { code: 'NOT_FOUND' } })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    scanRequests: () => requests.filter((r) => r.method === 'POST' && r.path === '/scans').map((r) => r.body),
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}

/** Virtual time: sleep advances it at once, so the tests do not wait for real seconds. */
export function fakeClock(start = Date.parse('2026-12-07T10:00:00.250Z')) {
  let now = start
  const sleeps: number[] = []
  return {
    sleeps,
    now: () => now,
    sleep: async (ms: number) => {
      sleeps.push(ms)
      now += Math.max(0, ms)
      await new Promise((resolve) => setImmediate(resolve))
    },
  }
}
