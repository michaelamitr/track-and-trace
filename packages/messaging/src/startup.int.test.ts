import type { NatsConnection } from '@nats-io/transport-node'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { connectNats } from './connection.js'
import { LOGISTICS_STREAM } from './stream.js'
import { NatsSetupError, setupNats, verifyConsumer, verifyStream } from './setup.js'
import { startNatsInBackground, type NatsStartup, type NatsStartupOptions } from './startup.js'
import { startNats, type TestNats } from './test-nats.js'

let nats: TestNats
const opened: NatsStartup[] = []
const connections: NatsConnection[] = []

beforeAll(async () => {
  nats = await startNats({ restartable: true })
})

afterAll(async () => {
  await nats?.stop()
})

afterEach(async () => {
  for (const startup of opened.splice(0)) {
    await startup.stopWaiting()
    await startup.close()
  }
  for (const nc of connections.splice(0)) await nc.close()
  await nats.jsm.streams.delete(LOGISTICS_STREAM.name).catch(() => {})
})

function spyLog() {
  return { info: vi.fn(), warn: vi.fn() }
}

function messages(spy: ReturnType<typeof vi.fn>, msg: string): number {
  return spy.mock.calls.filter((call) => call[1] === msg).length
}

function start(options: Partial<NatsStartupOptions> & Pick<NatsStartupOptions, 'log'>): NatsStartup {
  const startup = startNatsInBackground({
    url: nats.url,
    name: 'test',
    verify: verifyStream,
    onReady: () => {},
    timing: { retryMs: 50, waitingLogIntervalMs: 60_000 },
    ...options,
  })
  opened.push(startup)
  return startup
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe('connectNats with a logger', () => {
  it('d. logs a lost connection once and its return once, however many reconnect attempts there are', async () => {
    const log = spyLog()
    const nc = await connectNats(nats.url, { maxReconnectAttempts: -1, reconnectTimeWait: 100, log })
    connections.push(nc)

    await nats.stopServer()
    try {
      await vi.waitFor(() => expect(messages(log.warn, 'NATS connection lost')).toBe(1))
      // About ten reconnect attempts.
      await sleep(1_000)
    } finally {
      await nats.startServer()
    }
    await vi.waitFor(() => expect(messages(log.info, 'NATS connection restored')).toBe(1), { timeout: 10_000 })

    expect(messages(log.warn, 'NATS connection lost')).toBe(1)
    expect(log.warn).toHaveBeenCalledTimes(1)
    expect(log.info).toHaveBeenCalledTimes(1)
  }, 30_000)
})

describe('startNatsInBackground', () => {
  it('a/d. waits while NATS is down, logs it once per interval, then connects, verifies and calls onReady once', async () => {
    await setupNats(nats.jsm)
    const log = spyLog()
    const onReady = vi.fn()
    await nats.stopServer()
    let startup: NatsStartup
    try {
      startup = start({ log, onReady, timing: { retryMs: 50, waitingLogIntervalMs: 1_500 } })

      // Many attempts (every 50 ms), one log line.
      await sleep(1_000)
      expect(messages(log.info, 'waiting for NATS')).toBe(1)
      expect(startup.connection()).toBeUndefined()
      // The next line only after the interval.
      await vi.waitFor(() => expect(messages(log.info, 'waiting for NATS')).toBe(2), { timeout: 3_000 })
      await sleep(500)
      expect(messages(log.info, 'waiting for NATS')).toBe(2)
      expect(onReady).not.toHaveBeenCalled()
    } finally {
      await nats.startServer()
    }

    await expect(startup.done).resolves.toBe('ready')
    expect(onReady).toHaveBeenCalledTimes(1)
    expect(startup.connection()).toBeDefined()
    expect(messages(log.info, 'NATS connected and verified')).toBe(1)
  }, 30_000)

  it('b. ends with a NatsSetupError when NATS works but the stream is missing, without calling onReady', async () => {
    const onReady = vi.fn()
    const startup = start({ log: spyLog(), onReady })

    await expect(startup.done).rejects.toThrow(NatsSetupError)
    await expect(startup.done).rejects.toThrow('Stream LOGISTICS_EVENTS not found. Run `pnpm nats:setup` first.')
    expect(onReady).not.toHaveBeenCalled()
    expect(startup.connection()).toBeUndefined()
  })

  it('b. ends with a NatsSetupError when the consumer is outdated', async () => {
    await setupNats(nats.jsm)
    await nats.jsm.consumers.update(LOGISTICS_STREAM.name, 'tracking', { max_deliver: 5 })
    const startup = start({
      log: spyLog(),
      verify: async (jsm) => {
        await verifyStream(jsm)
        await verifyConsumer(jsm, 'tracking')
      },
    })

    await expect(startup.done).rejects.toThrow('has an outdated config (max_deliver is 5, expected -1)')
  })

  it('retries other errors of the checks and of onReady, as NATS not being usable yet', async () => {
    await setupNats(nats.jsm)
    const log = spyLog()
    const verify = vi.fn().mockRejectedValueOnce(new Error('JetStream not ready')).mockResolvedValue(undefined)
    const onReady = vi.fn().mockRejectedValueOnce(new Error('consumer info timed out')).mockResolvedValue(undefined)
    const startup = start({ log, verify, onReady })

    await expect(startup.done).resolves.toBe('ready')
    expect(verify).toHaveBeenCalledTimes(3)
    expect(onReady).toHaveBeenCalledTimes(2)
    expect(log.info).toHaveBeenCalledWith({ reason: 'JetStream not ready' }, 'waiting for NATS')
  })

  it('e. stopWaiting ends the waiting at once; onReady is never called and done resolves "stopped"', async () => {
    const onReady = vi.fn()
    const startup = start({ url: 'nats://127.0.0.1:1', log: spyLog(), onReady, timing: { retryMs: 60_000 } })
    await sleep(200)

    const started = Date.now()
    await startup.stopWaiting()
    await expect(startup.done).resolves.toBe('stopped')
    await startup.close()

    expect(Date.now() - started).toBeLessThan(500)
    expect(onReady).not.toHaveBeenCalled()
  })

  it('stopWaiting waits for an onReady in progress, so nothing starts after it', async () => {
    await setupNats(nats.jsm)
    let finish!: () => void
    let entered!: () => void
    const inOnReady = new Promise<void>((resolve) => (entered = resolve))
    const startup = start({
      log: spyLog(),
      onReady: () => {
        entered()
        return new Promise<void>((resolve) => (finish = resolve))
      },
    })
    await inOnReady

    let stopped = false
    const stopping = startup.stopWaiting().then(() => (stopped = true))
    await sleep(100)
    expect(stopped).toBe(false)
    finish()
    await stopping

    expect(stopped).toBe(true)
  })
})
