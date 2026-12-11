-- Up Migration
-- The quarantine of ADR-0015, as in Tracking and SLA Monitoring: messages that
-- are not a valid event (INVALID) and valid events whose processing failed on
-- the 5th or a later delivery (PROCESSING_FAILED). The raw message is stored as bytes.
CREATE TABLE quarantined_events (
  id              bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  reason          text        NOT NULL CHECK (reason IN ('INVALID', 'PROCESSING_FAILED')),
  event_id        uuid        NULL,
  shipment_id     uuid        NULL,
  subject         text        NOT NULL,
  stream_sequence bigint      NOT NULL UNIQUE CHECK (stream_sequence > 0),
  raw_message     bytea       NOT NULL,
  -- What was wrong (INVALID) or the error text (PROCESSING_FAILED).
  details         text        NOT NULL,
  detected_at     timestamptz NOT NULL DEFAULT now()
);

-- GET /quarantine lists the newest first.
CREATE INDEX quarantined_events_detected_at_idx ON quarantined_events (detected_at DESC, id DESC);

-- Down Migration
DROP TABLE quarantined_events;
