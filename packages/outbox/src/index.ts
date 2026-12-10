// The transactional outbox as a technique (ADR-0009; ADR-0013, amendment 2026-12-10):
// writing an event in the caller's transaction and the relay that publishes it.
// Each service keeps its own outbox table (its own migration), its own events and
// decides when to write them; this package knows no other table and no business logic.
export * from './insert.js'
export * from './relay.js'
