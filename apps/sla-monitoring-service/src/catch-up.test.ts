import { describe, expect, it } from 'vitest'
import { CatchUpGate, watchConnection } from './catch-up.js'

describe('CatchUpGate (ADR-0018 S2)', () => {
  it('is closed at startup until the consumer is idle for the first time', () => {
    const gate = new CatchUpGate()
    expect(gate.caughtUp).toBe(false)
    gate.delivered(0)
    expect(gate.caughtUp).toBe(false)
    gate.idle()
    expect(gate.caughtUp).toBe(true)
  })

  it('closes when a message is delivered while others are pending, and opens on the next idle', () => {
    const gate = new CatchUpGate()
    gate.idle()
    gate.delivered(0)
    expect(gate.caughtUp).toBe(true)
    gate.delivered(3)
    expect(gate.caughtUp).toBe(false)
    gate.idle()
    expect(gate.caughtUp).toBe(true)
  })

  it('closes on a NATS disconnect; idle does not open it until the connection is back', () => {
    const gate = new CatchUpGate()
    gate.idle()
    gate.disconnected()
    expect(gate.caughtUp).toBe(false)
    gate.idle()
    expect(gate.caughtUp).toBe(false)
    gate.reconnected()
    expect(gate.caughtUp).toBe(false)
    gate.idle()
    expect(gate.caughtUp).toBe(true)
  })

  it('watchConnection follows the status of the connection', async () => {
    const gate = new CatchUpGate()
    gate.idle()
    let push!: (status: { type: string }) => void
    const statuses = {
      async *[Symbol.asyncIterator]() {
        for (;;) yield await new Promise<{ type: string }>((resolve) => (push = resolve))
      },
    }
    watchConnection({ status: () => statuses }, gate)
    await new Promise((resolve) => setImmediate(resolve))

    push({ type: 'disconnect' })
    await new Promise((resolve) => setImmediate(resolve))
    expect(gate.caughtUp).toBe(false)
    push({ type: 'reconnect' })
    await new Promise((resolve) => setImmediate(resolve))
    gate.idle()
    expect(gate.caughtUp).toBe(true)
  })
})
