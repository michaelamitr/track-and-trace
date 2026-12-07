import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import { startService, stopAllProcesses, type TestProcess } from '@tt/lifecycle/testing'
import { LOGISTICS_STREAM, setupNats } from '@tt/messaging'
import { startNats, streamMessages, type TestNats } from '@tt/messaging/testing'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const PACKAGE_DIR = fileURLToPath(new URL('..', import.meta.url))

let nats: TestNats

beforeAll(async () => {
  nats = await startNats({ restartable: true })
})

afterAll(async () => {
  await nats?.stop()
})

beforeEach(async () => {
  // A server without the stream, as before `pnpm nats:setup`.
  await nats.jsm.streams.delete(LOGISTICS_STREAM.name).catch(() => {})
})

// Every started service ends here, also when its test failed or timed out:
// SIGTERM, then SIGKILL; before the containers are stopped in afterAll.
afterEach(async () => {
  await stopAllProcesses()
})

/** Starts main.ts like `pnpm start` (without .env) and expects it to exit with an error. */
async function startServiceExpectingFailure(env: Record<string, string>) {
  const service = startService({ cwd: PACKAGE_DIR, env })
  const { code } = await service.exited
  if (code === 0) throw new Error('main.ts exited successfully')
  return { code, output: service.output() }
}

async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  server.close()
  await once(server, 'close')
  return port
}

/** Starts main.ts and waits until it answers HTTP (live), whatever NATS does. */
async function startLiveService(natsUrl: string): Promise<TestProcess & { url: string }> {
  const port = await freePort()
  const service = startService({ cwd: PACKAGE_DIR, env: { NATS_URL: natsUrl, SCAN_INGESTION_PORT: String(port) } })
  const url = `http://127.0.0.1:${port}`
  await vi.waitFor(async () => expect((await fetch(`${url}/health/live`)).status).toBe(200), {
    timeout: 15_000,
    interval: 100,
  })
  return { ...service, url }
}

function postScan(url: string, eventId = randomUUID()) {
  return fetch(`${url}/scans`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      eventId,
      shipmentId: randomUUID(),
      type: 'ARRIVED_AT_HUB',
      occurredAt: new Date(Date.now() - 60_000).toISOString(),
      facilityId: 'DEPOT-BRNO',
      scannerId: 'SCANNER-17',
    }),
  })
}

const countLines = (output: string, msg: string) => output.split('\n').filter((line) => line.includes(`"msg":"${msg}"`)).length

describe('startup', () => {
  it('a. starts while NATS is down: live, not ready, scans get 503; after NATS is back it connects and accepts scans', async () => {
    await setupNats(nats.jsm)
    await nats.stopServer()
    let service: TestProcess & { url: string }
    try {
      service = await startLiveService(nats.url)

      const ready = await fetch(`${service.url}/health/ready`)
      expect(ready.status).toBe(503)
      expect(await ready.json()).toEqual({ status: 'not_ready', checks: { nats: 'failed' } })
      const scan = await postScan(service.url)
      expect(scan.status).toBe(503)
      expect((await scan.json()).error.code).toBe('DEPENDENCY_UNAVAILABLE')
      await vi.waitFor(() => expect(service.output()).toContain('"msg":"waiting for NATS"'))
      expect(service.child.exitCode).toBeNull()
    } finally {
      await nats.startServer()
    }

    await vi.waitFor(() => expect(service.output()).toContain('NATS connected and verified'), { timeout: 15_000 })
    expect((await fetch(`${service.url}/health/ready`)).status).toBe(200)
    const eventId = randomUUID()
    expect((await postScan(service.url, eventId)).status).toBe(202)
    expect((await streamMessages(nats.jsm)).map((m) => m.event.eventId)).toEqual([eventId])
    // Retried every 2 s, logged at most every 30 s.
    expect(countLines(service.output(), 'waiting for NATS')).toBe(1)
  }, 60_000)

  it('b. fails fast when NATS works but the stream is missing', async () => {
    const { code, output } = await startServiceExpectingFailure({ NATS_URL: nats.url, SCAN_INGESTION_PORT: String(await freePort()) })

    expect(code).toBe(1)
    expect(output).toContain('Run `pnpm nats:setup` first.')
    expect(output).toContain('cleanup after a failed start complete')
  })

  it('e. exits with 0 within the deadline on SIGTERM while it waits for NATS', async () => {
    const service = await startLiveService('nats://127.0.0.1:1')
    await vi.waitFor(() => expect(service.output()).toContain('waiting for NATS'))

    const started = Date.now()
    service.child.kill('SIGTERM')

    expect(await service.exited).toEqual({ code: 0, signal: null })
    expect(Date.now() - started).toBeLessThan(8_000)
    expect(service.output()).toContain('shutdown complete')
  })

  it('fails fast with a clear message for an invalid port', async () => {
    const { code, output } = await startServiceExpectingFailure({ SCAN_INGESTION_PORT: 'abc' })

    expect(code).toBe(1)
    expect(output).toContain('SCAN_INGESTION_PORT must be an integer')
  })
})
