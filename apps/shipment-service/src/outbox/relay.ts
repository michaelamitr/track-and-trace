// Shipment's outbox relay (ADR-0009) is the shared one of @tt/outbox
// (ADR-0013, amendment 2026-12-10); main.ts starts it once NATS is verified.
export {
  publishOutboxBatch,
  startOutboxRelay,
  type OutboxRelay,
  type OutboxRelayOptions,
  type RelayLogger,
} from '@tt/outbox'
