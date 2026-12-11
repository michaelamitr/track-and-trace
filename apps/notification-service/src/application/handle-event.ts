import type { EventHandler } from '@tt/messaging'
import { isNotificationEvent } from '../domain/notification.js'
import type { ProcessEvent } from './process-event.js'

export type HandlerLogger = {
  debug(obj: object, msg?: string): void
  info(obj: object, msg?: string): void
  warn(obj: object, msg?: string): void
}

/**
 * The handler of the "notification" consumer. processEvent resolves only after
 * the commit; only then is every notification that became SENT "sent": one
 * log line "notification sent" each (ADR-0019). A crash between the commit and
 * that line loses the line; the row stays SENT. A crash between the line and
 * the ack leads to a redelivery, which logs nothing again: the insert conflicts
 * and nothing is pending. If processing fails it throws, so the message is
 * retried or redelivered (ADR-0015), and nothing was logged as sent.
 */
export function createEventHandler(deps: { processEvent: ProcessEvent; log: HandlerLogger }): EventHandler {
  const { log } = deps
  return async function handleEvent(event, metadata) {
    if (!isNotificationEvent(event)) {
      // The consumer's filter subjects exclude it: a producer used a wrong subject.
      throw new Error(`Unexpected ${event.eventType} on ${metadata.subject}`)
    }
    const processed = await deps.processEvent(event)

    for (const sent of processed.sent) {
      log.info(
        {
          notificationId: sent.notificationId,
          shipmentId: sent.shipmentId,
          type: sent.type,
          recipientId: sent.recipientId,
          sourceEventId: sent.sourceEventId,
        },
        'notification sent',
      )
    }
    if (processed.outcome === 'exists') {
      log.debug(
        { eventId: event.eventId, shipmentId: event.shipmentId, type: processed.type },
        'notification of this type exists, skipped',
      )
    }
    log.info(
      {
        eventId: event.eventId,
        eventType: event.eventType,
        shipmentId: event.shipmentId,
        correlationId: event.correlationId,
        streamSequence: metadata.streamSequence,
        outcome: processed.outcome,
        notificationId: 'notificationId' in processed ? processed.notificationId : null,
      },
      'event handled',
    )
  }
}
