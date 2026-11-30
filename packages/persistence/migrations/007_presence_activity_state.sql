ALTER TABLE collaboration_presence_leases
  ADD COLUMN presence_state JSONB NOT NULL DEFAULT '{"state":"active"}'::jsonb,
  ADD COLUMN presence_state_updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

ALTER TABLE collaboration_presence_leases
  ADD CONSTRAINT collaboration_presence_state_valid CHECK (
    jsonb_typeof(presence_state) = 'object'
    AND presence_state ? 'state'
    AND presence_state->>'state' IN ('active', 'idle', 'focused')
    AND (
      presence_state->'cursor' IS NULL
      OR jsonb_typeof(presence_state->'cursor') = 'object'
    )
  );

CREATE INDEX collaboration_presence_state_order_idx
  ON collaboration_presence_leases
    (session_id, participant_id, presence_state_updated_at DESC, gateway_id, connection_id);
