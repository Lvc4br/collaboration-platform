CREATE TABLE collaboration_sessions (
  id UUID PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('active', 'closed')),
  created_at TIMESTAMPTZ NOT NULL,
  closed_at TIMESTAMPTZ,
  CHECK ((status = 'active' AND closed_at IS NULL) OR
         (status = 'closed' AND closed_at IS NOT NULL))
);

CREATE TABLE session_participants (
  session_id UUID NOT NULL REFERENCES collaboration_sessions(id) ON DELETE CASCADE,
  id UUID NOT NULL,
  display_name VARCHAR(80) NOT NULL CHECK (length(trim(display_name)) > 0),
  role TEXT NOT NULL CHECK (role IN ('owner', 'editor', 'viewer')),
  joined_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (session_id, id)
);

CREATE UNIQUE INDEX one_owner_per_session
  ON session_participants (session_id)
  WHERE role = 'owner';

CREATE TABLE session_access_tokens (
  token_hash CHAR(64) PRIMARY KEY,
  session_id UUID NOT NULL,
  participant_id UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (session_id, participant_id)
    REFERENCES session_participants(session_id, id) ON DELETE CASCADE
);

CREATE INDEX session_access_tokens_session_idx
  ON session_access_tokens (session_id);

CREATE TABLE session_invites (
  session_id UUID PRIMARY KEY REFERENCES collaboration_sessions(id) ON DELETE CASCADE,
  token_hash CHAR(64) NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
