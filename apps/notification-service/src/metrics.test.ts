import { DatabaseUnavailableError } from '@tt/db'
import { describe, expect, it } from 'vitest'
import { createGetMetrics } from './metrics.js'

describe('createGetMetrics', () => {
  it('returns the notification counts from the database, consumer null without NATS', async () => {
    const getMetrics = createGetMetrics({ countNotifications: async () => ({ sent: 5, pendingRecipient: 1 }), nc: () => undefined })

    await expect(getMetrics()).resolves.toEqual({ consumer: null, notifications: { sent: 5, pendingRecipient: 1 } })
  })

  it('returns notifications null when the database is unavailable or over its time limit', async () => {
    const getMetrics = createGetMetrics({
      countNotifications: async () => {
        throw new DatabaseUnavailableError({ cause: new Error('Query read timeout') })
      },
      nc: () => undefined,
    })

    await expect(getMetrics()).resolves.toEqual({ consumer: null, notifications: null })
  })

  it('still fails on any other error', async () => {
    const bug = new Error('relation "notifications" does not exist')
    const getMetrics = createGetMetrics({
      countNotifications: async () => {
        throw bug
      },
      nc: () => undefined,
    })

    await expect(getMetrics()).rejects.toBe(bug)
  })
})
