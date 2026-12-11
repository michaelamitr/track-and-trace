-- Up Migration
-- What Notification knows about a shipment (ADR-0002, ADR-0019). A row is
-- created by whichever message about the shipment is processed first; every
-- message upserts it first, which locks it until the end of its transaction, so
-- messages about one shipment are serialized, also with two instances.
--   recipient_id, tracking_number: from shipment.registered; null until it is
--     processed; the first stored values never change (a repeated registration
--     changes nothing).
CREATE TABLE notification_shipments (
  shipment_id     uuid PRIMARY KEY,
  recipient_id    text NULL,
  tracking_number text NULL,
  CONSTRAINT notification_shipments_registration_check
    CHECK ((recipient_id IS NULL) = (tracking_number IS NULL))
);

-- Down Migration
DROP TABLE notification_shipments;
