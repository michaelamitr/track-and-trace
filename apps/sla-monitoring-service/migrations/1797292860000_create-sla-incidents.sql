-- Up Migration
-- SLA incidents (ADR-0018). At most one per shipment, also with two writers at
-- the same time (UNIQUE shipment_id). Never deleted: a resolved incident stays.
CREATE TABLE sla_incidents (
  incident_id          uuid        PRIMARY KEY,
  shipment_id          uuid        NOT NULL UNIQUE REFERENCES sla_shipments (shipment_id),
  reason               text        NOT NULL CHECK (reason IN ('NOT_DELIVERED_IN_TIME', 'DELIVERED_LATE')),
  expected_delivery_at timestamptz NOT NULL,
  effective_deadline   timestamptz NOT NULL,
  delivered_at         timestamptz NULL,
  detected_at          timestamptz NOT NULL,
  status               text        NOT NULL CHECK (status IN ('OPEN', 'RESOLVED')),
  resolved_at          timestamptz NULL,
  resolution           text        NULL CHECK (resolution IN ('DELIVERED_ON_TIME_LATE_DATA')),
  CONSTRAINT sla_incidents_resolved_check
    CHECK ((status = 'RESOLVED') = (resolved_at IS NOT NULL AND resolution IS NOT NULL)),
  CONSTRAINT sla_incidents_late_check CHECK (reason <> 'DELIVERED_LATE' OR delivered_at IS NOT NULL)
);

-- GET /metrics counts incidents by status.
CREATE INDEX sla_incidents_status_idx ON sla_incidents (status);

-- Down Migration
DROP TABLE sla_incidents;
