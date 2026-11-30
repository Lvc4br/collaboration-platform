CREATE TABLE collaboration_presence_leases (
  gateway_id UUID NOT NULL,
  connection_id UUID NOT NULL,
  session_id UUID NOT NULL REFERENCES collaboration_sessions(id) ON DELETE CASCADE,
  participant_id UUID NOT NULL,
  display_name VARCHAR(80) NOT NULL CHECK (length(trim(display_name)) > 0),
  role TEXT NOT NULL CHECK (role IN ('owner', 'editor', 'viewer')),
  lease_expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (gateway_id, connection_id),
  FOREIGN KEY (session_id, participant_id)
    REFERENCES session_participants(session_id, id) ON DELETE CASCADE
);

CREATE INDEX collaboration_presence_session_expiry_idx
  ON collaboration_presence_leases (session_id, lease_expires_at);

CREATE INDEX collaboration_presence_expiry_idx
  ON collaboration_presence_leases (lease_expires_at);
