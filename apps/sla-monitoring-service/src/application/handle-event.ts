import type { EventHandler } from '@tt/messaging'
import { isSlaEvent, type ProcessEvent } from './process-event.js'

export type HandlerLogger = {
  info(obj: object, msg?: string): void
  warn(obj: object, msg?: string): void
}

/**
 * The handler of the "sla-monitoring" consumer: processes the event and writes
 * one structured log line. If processing fails it throws, so the message is
 * retried or redelivered (ADR-0015).
 */
export function createEventHandler(deps: { processEvent: ProcessEvent; log: HandlerLogger }): EventHandler {
  return async function handleEvent(event, metadata) {
    if (!isSlaEvent(event)) {
      // The consumer's filter subjects exclude it: a producer used a wrong subject.
      throw new Error(`Unexpected ${event.eventType} on ${metadata.subject}`)
    }
    const processed = await deps.processEvent(event)
    deps.log.info(
      {
        eventId: event.eventId,
        eventType: event.eventType,
        shipmentId: event.shipmentId,
        correlationId: event.correlationId,
        streamSequence: metadata.streamSequence,
        result: processed.result,
        incident: processed.incident,
        incidentId: processed.incidentId,
      },
      'event handled',
    )
  }
}
