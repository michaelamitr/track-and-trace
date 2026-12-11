import { describe, expect, it, vi } from 'vitest'
import { shutdown } from './shutdown.js'

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }

describe('shutdown', () => {
  it('stops waiting for NATS, then the consumer, then closes HTTP, NATS and the pool; exit code 0', async () => {
    const order: string[] = []
    const step = (name: string) => async () => {
      order.push(`${name} started`)
      await new Promise((resolve) => setTimeout(resolve, 5))
      order.push(`${name} done`)
    }

    const code = await shutdown(
      {
        nats: { stopWaiting: step('nats startup'), close: step('nats') },
        consumer: { stop: step('consumer') },
        app: { close: step('http') },
        pool: { end: step('pool') },
      },
      log,
    )

    expect(code).toBe(0)
    expect(order).toEqual(
      ['nats startup', 'consumer', 'http', 'nats', 'pool'].flatMap((name) => [`${name} started`, `${name} done`]),
    )
  })

  it('skips what was not opened, such as the consumer while NATS was still awaited', async () => {
    const close = vi.fn(async () => {})

    const code = await shutdown({ nats: { stopWaiting: async () => {}, close }, app: { close } }, log)

    expect(code).toBe(0)
    expect(close).toHaveBeenCalledTimes(2)
  })

  it('resolves to 1 when the deadline passes', async () => {
    const stuck = { stop: () => new Promise<void>(() => {}) }

    const code = await shutdown({ consumer: stuck, pool: { end: async () => {} } }, log, 50)

    expect(code).toBe(1)
  })
})
