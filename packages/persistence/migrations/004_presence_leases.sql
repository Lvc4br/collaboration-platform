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

CREATE OR REPLACE FUNCTION collaboration_notify_presence_lease_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  changed RECORD;
BEGIN
  FOR changed IN
    SELECT DISTINCT session_id, participant_id FROM old_rows
  LOOP
    PERFORM pg_notify(
      'collaboration_presence_events',
      json_build_object(
        'sessionId', changed.session_id,
        'participantId', changed.participant_id
      )::text
    );
  END LOOP;
  RETURN NULL;
END;
$$;

CREATE TRIGGER collaboration_presence_lease_delete_notify
AFTER DELETE ON collaboration_presence_leases
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT
EXECUTE FUNCTION collaboration_notify_presence_lease_delete();
