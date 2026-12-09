import { describe, expect, it } from 'vitest'
import { compareReadModels, describeQuarantine, isEmpty, type ReadModelSnapshot } from './snapshot.js'

const SHIPMENT = '0d40c8bb-e48f-4311-9223-1a54a7e197e4'

function snapshot(): ReadModelSnapshot {
  return {
    shipments: [
      {
        shipment_id: SHIPMENT,
        tracking_number: 'PF-1',
        status: 'AT_HUB',
        last_location: 'DEPOT-BRNO',
        last_event_at: '2026-10-28T09:30:00.000Z',
        delivered_at: null,
      },
    ],
    history: [
      { shipment_id: SHIPMENT, position: 1, event_id: 'e1', status: 'REGISTERED' },
      { shipment_id: SHIPMENT, position: 2, event_id: 'e2', status: 'AT_HUB' },
    ],
    conflicts: [{ shipment_id: SHIPMENT, stream_sequence: '7', event_id: 'e2', differing_fields: ['data.scannerId'] }],
  }
}

describe('compareReadModels', () => {
  it('finds nothing for an equal read model', () => {
    expect(compareReadModels(snapshot(), snapshot())).toEqual([])
  })

  it('names the table, the key and the changed column with both values', () => {
    const after = snapshot()
    after.shipments[0]!.status = 'DELIVERED'
    after.conflicts[0]!.differing_fields = ['data.facilityId']

    expect(compareReadModels(snapshot(), after)).toEqual([
      `shipment_tracking (shipment_id=${SHIPMENT}): status was "AT_HUB", is "DELIVERED"`,
      `tracking_conflicts (shipment_id=${SHIPMENT}, stream_sequence=7): differing_fields was ["data.scannerId"], is ["data.facilityId"]`,
    ])
  })

  it('reports rows missing and new after the rebuild', () => {
    const after = snapshot()
    after.history = [after.history[0]!, { shipment_id: SHIPMENT, position: 3, event_id: 'e2', status: 'AT_HUB' }]

    expect(compareReadModels(snapshot(), after)).toEqual([
      `tracking_history (shipment_id=${SHIPMENT}, position=2): missing after the rebuild`,
      `tracking_history (shipment_id=${SHIPMENT}, position=3): new after the rebuild`,
    ])
  })
})

describe('isEmpty', () => {
  it('is true only without any row', () => {
    expect(isEmpty({ shipments: [], history: [], conflicts: [] })).toBe(true)
    expect(isEmpty(snapshot())).toBe(false)
  })
})

describe('describeQuarantine', () => {
  it('lists every reason, also with 0', () => {
    expect(describeQuarantine({ INVALID: 2 }, ['INVALID', 'PROCESSING_FAILED'])).toBe('INVALID 2, PROCESSING_FAILED 0')
  })
})
