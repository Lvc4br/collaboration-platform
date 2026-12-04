CREATE TABLE session_credential_families (
  id UUID PRIMARY KEY,
  session_id UUID NOT NULL,
  participant_id UUID NOT NULL,
  generation BIGINT NOT NULL DEFAULT 0 CHECK (generation >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_rotated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  inactivity_expires_at TIMESTAMPTZ NOT NULL,
  absolute_expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  revocation_reason TEXT,
  FOREIGN KEY (session_id, participant_id)
    REFERENCES session_participants(session_id, id) ON DELETE CASCADE,
  CHECK (inactivity_expires_at <= absolute_expires_at)
);

CREATE UNIQUE INDEX one_active_credential_family_per_participant
  ON session_credential_families (session_id, participant_id)
  WHERE revoked_at IS NULL;

ALTER TABLE session_access_tokens
  ADD COLUMN family_id UUID REFERENCES session_credential_families(id) ON DELETE CASCADE,
  ADD COLUMN expires_at TIMESTAMPTZ,
  ADD COLUMN generation BIGINT NOT NULL DEFAULT 0;

-- Legacy access tokens are invalidated immediately. Participants must rejoin
-- with a valid invitation to receive a credential family and refresh token.
UPDATE session_access_tokens
SET expires_at = clock_timestamp()
WHERE expires_at IS NULL;

ALTER TABLE session_access_tokens
  ALTER COLUMN expires_at SET NOT NULL;

CREATE INDEX session_access_tokens_family_idx
  ON session_access_tokens (family_id);

CREATE TABLE session_refresh_tokens (
  token_hash CHAR(64) PRIMARY KEY,
  family_id UUID NOT NULL REFERENCES session_credential_families(id) ON DELETE CASCADE,
  generation BIGINT NOT NULL CHECK (generation >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  consumed_at TIMESTAMPTZ,
  consumed_by_operation_id UUID,
  UNIQUE (family_id, generation),
  CHECK ((consumed_at IS NULL AND consumed_by_operation_id IS NULL) OR
         (consumed_at IS NOT NULL AND consumed_by_operation_id IS NOT NULL))
);

CREATE UNIQUE INDEX session_refresh_operation_id_idx
  ON session_refresh_tokens (family_id, consumed_by_operation_id)
  WHERE consumed_by_operation_id IS NOT NULL;

CREATE INDEX session_refresh_tokens_family_idx
  ON session_refresh_tokens (family_id);
