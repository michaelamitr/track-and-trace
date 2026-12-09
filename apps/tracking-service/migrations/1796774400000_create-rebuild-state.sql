-- Up Migration
-- The rebuild marker (ADR-0017): a row exists while a rebuild by event replay
-- has not finished. `pnpm tracking:rebuild` inserts it in the transaction that
-- empties the other tables; Tracking deletes it once it has caught up with the
-- stream. At most one row.
CREATE TABLE rebuild_state (
  singleton  boolean     PRIMARY KEY DEFAULT true CHECK (singleton = true),
  started_at timestamptz NOT NULL
);

-- Down Migration
DROP TABLE rebuild_state;
