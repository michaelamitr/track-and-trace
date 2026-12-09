import { DatabaseUnavailableError } from '@tt/db'
import { describe, expect, it } from 'vitest'
import { createGetMetrics } from './metrics.js'

// GET /metrics must answer during a database outage (ADR-0017 R7).

describe('createGetMetrics', () => {
  it('returns rebuilding from the database', async () => {
    const getMetrics = createGetMetrics({ isRebuilding: async () => true, nc: () => undefined })

    await expect(getMetrics()).resolves.toEqual({ rebuilding: true, consumer: null })
  })

  it('returns rebuilding null when the database is unavailable or over its time limit', async () => {
    const getMetrics = createGetMetrics({
      isRebuilding: async () => {
        throw new DatabaseUnavailableError({ cause: new Error('Query read timeout') })
      },
      nc: () => undefined,
    })

    await expect(getMetrics()).resolves.toEqual({ rebuilding: null, consumer: null })
  })

  it('still fails on any other error', async () => {
    const bug = new Error('column "rebuilding" does not exist')
    const getMetrics = createGetMetrics({
      isRebuilding: async () => {
        throw bug
      },
      nc: () => undefined,
    })

    await expect(getMetrics()).rejects.toBe(bug)
  })
})
