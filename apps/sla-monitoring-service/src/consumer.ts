import type { JetStreamClient } from '@nats-io/jetstream'
import { DatabaseUnavailableError } from '@tt/db'
import {
  consumeEvents,
  type ConsumeHandle,
  type ConsumeOptions,
  type ConsumerLogger,
  type ConsumerTiming,
  type EventHandler,
} from '@tt/messaging'
import type pg from 'pg'
import { createEventHandler, type HandlerLogger } from './application/handle-event.js'
import { createProcessEvent } from './application/process-event.js'
import { createQuarantine } from './application/quarantine.js'
import type { CatchUpGate } from './catch-up.js'
import type { Clock } from './clock.js'

/**
 * SLA's classification (ADR-0015 rule 1), as in Tracking: only an unavailable
 * database is transient (including both time limits); every other error is permanent.
 */
export function isTransient(err: unknown): boolean {
  return err instanceof DatabaseUnavailableError
}

export type SlaConsumerDeps = {
  pool: pg.Pool
  log: HandlerLogger & ConsumerLogger
  gate: CatchUpGate
  gracePeriodMs: number
  clock: Clock
  timing?: Partial<ConsumerTiming>
}

/**
 * The options of the "sla-monitoring" consumer: every delivery with messages
 * still pending clears the catch-up gate before it is processed, and onIdle
 * sets it (ADR-0018 S2). Tests wrap `handler`.
 */
export function slaConsumeOptions(deps: SlaConsumerDeps): ConsumeOptions & { handler: EventHandler } {
  const { pool, log, gate } = deps
  const handle = createEventHandler({
    processEvent: createProcessEvent({ pool, gracePeriodMs: deps.gracePeriodMs, clock: deps.clock }),
    log,
  })
  return {
    handler: (event, metadata) => {
      gate.delivered(metadata.pending)
      return handle(event, metadata)
    },
    isTransient,
    quarantine: createQuarantine({ pool }),
    log,
    onIdle: () => gate.idle(),
    ...(deps.timing ? { timing: deps.timing } : {}),
  }
}

/** The "sla-monitoring" consumer as main.ts runs it (DeliverPolicy All: the whole history, S6). */
export function startSlaConsumer(deps: SlaConsumerDeps & { js: JetStreamClient }): Promise<ConsumeHandle> {
  return consumeEvents(deps.js, 'sla-monitoring', slaConsumeOptions(deps))
}
