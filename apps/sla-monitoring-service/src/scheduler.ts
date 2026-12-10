import { withTransaction, translateDatabaseError } from '@tt/db'
import { StopSignal } from '@tt/messaging'
import type pg from 'pg'
import { applySlaDecision } from './application/apply-decision.js'
import type { Clock } from './clock.js'
import { findDueShipments, lockSlaState } from './db/sla-state.js'
import { evaluateSla } from './domain/sla.js'

/** Shipments checked per round at most. */
export const DEADLINE_BATCH_SIZE = 100

export type SchedulerLogger = {
  debug(obj: object, msg?: string): void
  info(obj: object, msg?: string): void
  warn(obj: object, msg?: string): void
}

export type RoundResult = { skipped: true } | { skipped: false; due: number; opened: number }

export type DeadlineScheduler = {
  /** One round now; tests call it with a fake clock instead of waiting. */
  runOnce(): Promise<RoundResult>
  /** Runs a round every `intervalMs` until stop(), which lets the round in progress finish. */
  start(intervalMs: number): { stop(): Promise<void> }
}

/**
 * The deadline scheduler (ADR-0018, rule 2 of the assignment), inside the
 * service. A round runs only while the consumer has caught up (S2); otherwise
 * it is skipped and logged at debug. A round takes the registered shipments
 * past their deadline without a delivery and without an incident (at most
 * DEADLINE_BATCH_SIZE) and, in one transaction each, locks the shipment,
 * evaluates it again and opens a NOT_DELIVERED_IN_TIME incident with its
 * outbox row. Two rounds at once (two instances) open one incident: the row
 * lock and UNIQUE shipment_id.
 */
export function createDeadlineScheduler(deps: {
  pool: pg.Pool
  clock: Clock
  isCaughtUp: () => boolean
  log: SchedulerLogger
  batchSize?: number
}): DeadlineScheduler {
  const { pool, clock, log } = deps
  const batchSize = deps.batchSize ?? DEADLINE_BATCH_SIZE

  async function runOnce(): Promise<RoundResult> {
    if (!deps.isCaughtUp()) {
      log.debug({}, 'deadline check skipped: consumer not caught up')
      return { skipped: true }
    }
    const now = clock.now()
    let due: string[]
    try {
      due = await findDueShipments(pool, now, batchSize)
    } catch (err) {
      throw translateDatabaseError(err)
    }
    let opened = 0
    for (const shipmentId of due) {
      // Stop early if messages arrived meanwhile: one of them may be the delivery.
      if (!deps.isCaughtUp()) break
      const applied = await withTransaction(pool, async (client) => {
        const state = await lockSlaState(client, shipmentId)
        if (!state) return null
        return applySlaDecision(client, state, evaluateSla(state.shipment, state.incident, now), now)
      })
      if (applied?.change === 'opened') {
        opened += 1
        log.info(
          { shipmentId, correlationId: shipmentId, incidentId: applied.incident?.incidentId, reason: 'NOT_DELIVERED_IN_TIME' },
          'SLA incident opened',
        )
      }
    }
    return { skipped: false, due: due.length, opened }
  }

  function start(intervalMs: number) {
    const signal = new StopSignal()
    const running = (async () => {
      while (await signal.sleep(intervalMs)) {
        try {
          await runOnce()
        } catch (err) {
          // The next round tries again; nothing was half written (one transaction per incident).
          log.warn({ err }, 'deadline check failed, will retry')
        }
      }
    })()
    return {
      async stop() {
        signal.stop()
        await running
      },
    }
  }

  return { runOnce, start }
}
