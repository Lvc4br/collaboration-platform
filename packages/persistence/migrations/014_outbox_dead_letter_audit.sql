CREATE TABLE collaboration_event_outbox_audit (
  audit_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  outbox_id BIGINT NOT NULL REFERENCES collaboration_event_outbox(outbox_id) ON DELETE RESTRICT,
  event_id TEXT NOT NULL,
  action VARCHAR(32) NOT NULL CHECK (action IN ('replay')),
  operator_label VARCHAR(80) NOT NULL,
  reason VARCHAR(500) NOT NULL,
  previous_attempts INTEGER NOT NULL CHECK (previous_attempts >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX collaboration_event_outbox_audit_event_idx
  ON collaboration_event_outbox_audit (event_id, created_at DESC);
