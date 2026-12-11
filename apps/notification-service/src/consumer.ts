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
import type { Clock } from './clock.js'

/**
 * Notification's classification (ADR-0015 rule 1), as in Tracking and SLA: only
 * an unavailable database is transient (including both time limits); every
 * other error is permanent.
 */
export function isTransient(err: unknown): boolean {
  return err instanceof DatabaseUnavailableError
}

export type NotificationConsumerDeps = {
  pool: pg.Pool
  log: HandlerLogger & ConsumerLogger
  clock: Clock
  timing?: Partial<ConsumerTiming>
}

/** The options of the "notification" consumer. Tests wrap `handler`. */
export function notificationConsumeOptions(deps: NotificationConsumerDeps): ConsumeOptions & { handler: EventHandler } {
  const { pool, log } = deps
  return {
    handler: createEventHandler({ processEvent: createProcessEvent({ pool, clock: deps.clock }), log }),
    isTransient,
    quarantine: createQuarantine({ pool }),
    log,
    ...(deps.timing ? { timing: deps.timing } : {}),
  }
}

/** The "notification" consumer as main.ts runs it (DeliverPolicy All: the whole history, N3). */
export function startNotificationConsumer(deps: NotificationConsumerDeps & { js: JetStreamClient }): Promise<ConsumeHandle> {
  return consumeEvents(deps.js, 'notification', notificationConsumeOptions(deps))
}
