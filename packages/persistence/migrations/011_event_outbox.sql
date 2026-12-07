CREATE TABLE collaboration_event_outbox (
  outbox_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id TEXT NOT NULL UNIQUE,
  event_type VARCHAR(96) NOT NULL CHECK (event_type ~ '^[a-z][a-z0-9._-]*$'),
  aggregate_id TEXT NOT NULL,
  aggregate_sequence BIGINT NOT NULL CHECK (aggregate_sequence > 0),
  payload JSONB NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  published_at TIMESTAMPTZ,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  locked_until TIMESTAMPTZ,
  locked_by TEXT,
  dead_lettered_at TIMESTAMPTZ,
  last_error TEXT,
  UNIQUE (event_type, aggregate_id, aggregate_sequence)
);

CREATE INDEX collaboration_event_outbox_pending_idx
  ON collaboration_event_outbox (available_at, outbox_id)
  WHERE published_at IS NULL AND dead_lettered_at IS NULL;
