-- Up Migration
-- Simulated notifications (ADR-0019). Sending is this row in status SENT plus
-- one log line after the commit. Never deleted; a SENT row never changes.
--   N1: at most one notification per shipment and type (UNIQUE), whatever the
--       number of copies, redeliveries or different events of that type.
--   N2: PENDING_RECIPIENT while the shipment's registration is not processed;
--       recipient_id, tracking_number, message and sent_at are set together
--       when it becomes SENT.
--   source_event_id: the eventId of the event that created the notification.
--   effective_deadline: from sla.breached (SLA_BREACHED only); kept so that
--       the message can be written when a pending notification is sent.
CREATE TABLE notifications (
  notification_id    uuid        PRIMARY KEY,
  shipment_id        uuid        NOT NULL REFERENCES notification_shipments (shipment_id),
  type               text        NOT NULL CHECK (type IN ('DELIVERED', 'SLA_BREACHED')),
  status             text        NOT NULL CHECK (status IN ('PENDING_RECIPIENT', 'SENT')),
  recipient_id       text        NULL,
  tracking_number    text        NULL,
  message            text        NULL,
  source_event_id    uuid        NOT NULL,
  effective_deadline timestamptz NULL,
  created_at         timestamptz NOT NULL,
  sent_at            timestamptz NULL,
  CONSTRAINT notifications_shipment_type_key UNIQUE (shipment_id, type),
  CONSTRAINT notifications_sent_check CHECK (
    (status = 'SENT') = (recipient_id IS NOT NULL AND tracking_number IS NOT NULL AND message IS NOT NULL AND sent_at IS NOT NULL)
    AND (status = 'PENDING_RECIPIENT') = (recipient_id IS NULL AND tracking_number IS NULL AND message IS NULL AND sent_at IS NULL)
  ),
  CONSTRAINT notifications_deadline_check CHECK ((type = 'SLA_BREACHED') = (effective_deadline IS NOT NULL))
);

-- GET /metrics counts notifications by status.
CREATE INDEX notifications_status_idx ON notifications (status);

-- Down Migration
DROP TABLE notifications;
