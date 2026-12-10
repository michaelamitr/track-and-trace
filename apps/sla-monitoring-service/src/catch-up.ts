/**
 * Whether the consumer has caught up with the stream (ADR-0018 S2). The
 * deadline scheduler runs only while it has: a delivery still waiting in the
 * stream must not be reported as missing.
 *
 * - false at startup, until the consumer is idle for the first time;
 * - idle(): set by consumeEvents' onIdle (no message pending), unless NATS is disconnected;
 * - delivered(pending): cleared when a message is delivered while others are pending;
 * - disconnected(): cleared when the NATS connection is lost; after reconnected(),
 *   the next idle() sets it again.
 */
export class CatchUpGate {
  #caughtUp = false
  #disconnected = false

  get caughtUp(): boolean {
    return this.#caughtUp
  }

  idle(): void {
    if (!this.#disconnected) this.#caughtUp = true
  }

  delivered(pending: number): void {
    if (pending > 0) this.#caughtUp = false
  }

  disconnected(): void {
    this.#disconnected = true
    this.#caughtUp = false
  }

  reconnected(): void {
    this.#disconnected = false
  }
}

/** Clears the gate on every disconnect of `nc` (ADR-0018); ends when the connection is closed. */
export function watchConnection(
  nc: { status(): AsyncIterable<{ type: string }> },
  gate: CatchUpGate,
): void {
  void (async () => {
    for await (const status of nc.status()) {
      if (status.type === 'disconnect') gate.disconnected()
      else if (status.type === 'reconnect') gate.reconnected()
    }
  })().catch(() => {})
}
