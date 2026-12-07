CREATE TABLE collaboration_event_aggregate_sequences (
  aggregate_id TEXT PRIMARY KEY,
  last_sequence BIGINT NOT NULL CHECK (last_sequence > 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
