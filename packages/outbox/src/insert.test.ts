import { describe, expect, it, vi } from 'vitest'
import { insertOutboxEvent } from './insert.js'
import { sampleEvent } from './test-support.js'

describe('insertOutboxEvent', () => {
  it('writes the eventId, the subject derived from the event and the whole envelope', async () => {
    const query = vi.fn(async () => ({}))
    const event = sampleEvent()

    await insertOutboxEvent({ query } as never, event)

    expect(query).toHaveBeenCalledTimes(1)
    const [sql, values] = query.mock.calls[0] as unknown as [string, unknown[]]
    expect(sql).toMatch(/^INSERT INTO outbox \(event_id, subject, payload\)/)
    expect(values).toEqual([event.eventId, 'logistics.shipment.registered.v1', JSON.stringify(event)])
  })
})
