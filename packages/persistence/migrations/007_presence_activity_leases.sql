CREATE TABLE collaboration_presence_activity_leases (
  gateway_id UUID NOT NULL,
  connection_id UUID NOT NULL,
  session_id UUID NOT NULL,
  participant_id UUID NOT NULL,
  state VARCHAR(16) NOT NULL
    CHECK (state IN ('active', 'idle', 'focused')),
  cursor JSONB
    CHECK (
      cursor IS NULL OR (
        jsonb_typeof(cursor) = 'object'
        AND cursor ? 'documentUri'
        AND cursor ? 'line'
        AND cursor ? 'character'
        AND jsonb_typeof(cursor->'documentUri') = 'string'
        AND char_length(cursor->>'documentUri') BETWEEN 1 AND 2048
        AND jsonb_typeof(cursor->'line') = 'number'
        AND (cursor->>'line') ~ '^(0|[1-9][0-9]*)$'
        AND jsonb_typeof(cursor->'character') = 'number'
        AND (cursor->>'character') ~ '^(0|[1-9][0-9]*)$'
      )
    ),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (gateway_id, connection_id),
  FOREIGN KEY (gateway_id, connection_id, session_id, participant_id)
    REFERENCES collaboration_presence_leases(gateway_id, connection_id, session_id, participant_id)
    ON DELETE CASCADE
);

CREATE INDEX collaboration_presence_activity_participant_idx
  ON collaboration_presence_activity_leases (session_id, participant_id, updated_at DESC);
