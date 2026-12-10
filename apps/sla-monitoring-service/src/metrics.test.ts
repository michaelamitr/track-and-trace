import { DatabaseUnavailableError } from '@tt/db'
import { describe, expect, it } from 'vitest'
import { createGetMetrics } from './metrics.js'

describe('createGetMetrics', () => {
  it('returns the incident counts from the database, consumer null without NATS', async () => {
    const getMetrics = createGetMetrics({ countIncidents: async () => ({ open: 2, resolved: 1 }), nc: () => undefined })

    await expect(getMetrics()).resolves.toEqual({ consumer: null, incidents: { open: 2, resolved: 1 } })
  })

  it('returns incidents null when the database is unavailable or over its time limit', async () => {
    const getMetrics = createGetMetrics({
      countIncidents: async () => {
        throw new DatabaseUnavailableError({ cause: new Error('Query read timeout') })
      },
      nc: () => undefined,
    })

    await expect(getMetrics()).resolves.toEqual({ consumer: null, incidents: null })
  })

  it('still fails on any other error', async () => {
    const bug = new Error('relation "sla_incidents" does not exist')
    const getMetrics = createGetMetrics({
      countIncidents: async () => {
        throw bug
      },
      nc: () => undefined,
    })

    await expect(getMetrics()).rejects.toBe(bug)
  })
})
