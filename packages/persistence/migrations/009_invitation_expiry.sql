ALTER TABLE session_invites
  ADD COLUMN expires_at TIMESTAMPTZ;

-- Existing invitations receive no extension of their original lifetime:
-- invitations older than 24 hours become invalid immediately after migration.
UPDATE session_invites
SET expires_at = created_at + INTERVAL '24 hours'
WHERE expires_at IS NULL;

ALTER TABLE session_invites
  ALTER COLUMN expires_at SET NOT NULL,
  ADD COLUMN revoked_at TIMESTAMPTZ;

ALTER TABLE session_invites
  ADD CONSTRAINT session_invites_revocation_after_creation
  CHECK (revoked_at IS NULL OR revoked_at >= created_at);
