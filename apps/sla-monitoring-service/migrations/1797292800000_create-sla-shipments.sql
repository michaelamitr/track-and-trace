-- Up Migration
-- SLA state per shipment (ADR-0018 S1): no per-message log. A row is created by
-- the first shipment.registered or parcel.delivered of a shipment, whichever is
-- processed first.
--   expected_delivery_at, effective_deadline: null until the registration is
--     processed; the deadline is expected_delivery_at + SLA_GRACE_PERIOD at that
--     time and never changes afterwards.
--   delivered_at: the earliest occurredAt of a parcel.delivered (R4);
--     delivered_event_id: the eventId of that delivery (causationId of sla.breached).
CREATE TABLE sla_shipments (
  shipment_id          uuid        PRIMARY KEY,
  expected_delivery_at timestamptz NULL,
  effective_deadline   timestamptz NULL,
  delivered_at         timestamptz NULL,
  delivered_event_id   uuid        NULL,
  CONSTRAINT sla_shipments_registration_check
    CHECK ((expected_delivery_at IS NULL) = (effective_deadline IS NULL)),
  CONSTRAINT sla_shipments_deadline_check CHECK (effective_deadline >= expected_delivery_at),
  CONSTRAINT sla_shipments_delivery_check CHECK ((delivered_at IS NULL) = (delivered_event_id IS NULL))
);

-- The deadline scheduler looks only at registered shipments without a delivery.
CREATE INDEX sla_shipments_due_idx ON sla_shipments (effective_deadline)
  WHERE delivered_at IS NULL AND effective_deadline IS NOT NULL;

-- Down Migration
DROP TABLE sla_shipments;
