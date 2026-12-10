// Shipment's outbox (ADR-0009) uses the shared technique of @tt/outbox
// (ADR-0013, amendment 2026-12-10); its table is created by Shipment's own migration.
export { insertOutboxEvent } from '@tt/outbox'
