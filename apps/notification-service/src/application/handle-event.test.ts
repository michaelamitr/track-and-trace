import { describe, expect, it, vi } from 'vitest'
import { breached, delivered, registered, SHIPMENT_ID } from '../test-events.js'
import { createEventHandler } from './handle-event.js'
import type { ProcessEventResult } from './process-event.js'

const metadata = { streamSequence: 7, subject: 'logistics.parcel.delivered.v1', deliveryCount: 1, pending: 0 }

function setup(result: ProcessEventResult | Error) {
  const order: string[] = []
  const log = {
    debug: vi.fn((_obj: object, msg?: string) => order.push(`debug ${msg}`)),
    info: vi.fn((_obj: object, msg?: string) => order.push(`info ${msg}`)),
    warn: vi.fn(),
  }
  const processEvent = vi.fn(async () => {
    order.push('committed')
    if (result instanceof Error) throw result
    return result
  })
  return { handle: createEventHandler({ processEvent, log }), log, order, processEvent }
}

const sentOne = (notificationId: string, sourceEventId: string) => ({
  notificationId,
  shipmentId: SHIPMENT_ID,
  type: 'DELIVERED' as const,
  recipientId: 'CUST-42',
  sourceEventId,
})

describe('createEventHandler', () => {
  it('logs "notification sent" only after processEvent has committed, then "event handled"', async () => {
    const event = delivered()
    const { handle, log, order } = setup({ outcome: 'sent', notificationId: 'n-1', sent: [sentOne('n-1', event.eventId)] })

    await handle(event, metadata)

    expect(order).toEqual(['committed', 'info notification sent', 'info event handled'])
    expect(log.info).toHaveBeenCalledWith(
      { notificationId: 'n-1', shipmentId: SHIPMENT_ID, type: 'DELIVERED', recipientId: 'CUST-42', sourceEventId: event.eventId },
      'notification sent',
    )
    expect(log.info).toHaveBeenLastCalledWith(
      expect.objectContaining({ eventId: event.eventId, outcome: 'sent', notificationId: 'n-1', streamSequence: 7 }),
      'event handled',
    )
  })

  it('a registration logs one line per pending notification it sent', async () => {
    const { handle, order } = setup({ outcome: 'registration', sent: [sentOne('n-1', 'a'), sentOne('n-2', 'b')] })

    await handle(registered(), metadata)

    expect(order).toEqual(['committed', 'info notification sent', 'info notification sent', 'info event handled'])
  })

  it('pending and existing notifications log no "notification sent"; an existing one is logged at debug', async () => {
    const pending = setup({ outcome: 'pending', notificationId: 'n-1', sent: [] })
    await pending.handle(breached(), metadata)
    expect(pending.order).toEqual(['committed', 'info event handled'])

    const exists = setup({ outcome: 'exists', type: 'DELIVERED', sent: [] })
    await exists.handle(delivered(), metadata)
    expect(exists.order).toEqual(['committed', 'debug notification of this type exists, skipped', 'info event handled'])
  })

  it('a failed processing logs nothing and throws, so the message is retried', async () => {
    const { handle, log } = setup(new Error('database down'))

    await expect(handle(delivered(), metadata)).rejects.toThrow('database down')
    expect(log.info).not.toHaveBeenCalled()
  })

  it('an event outside the filter is a permanent error', async () => {
    const { handle, processEvent } = setup({ outcome: 'registration', sent: [] })

    await expect(handle({ ...delivered(), eventType: 'parcel.accepted' }, metadata)).rejects.toThrow('Unexpected parcel.accepted')
    expect(processEvent).not.toHaveBeenCalled()
  })
})
