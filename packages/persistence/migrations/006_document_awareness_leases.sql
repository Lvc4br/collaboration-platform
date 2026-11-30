ALTER TABLE collaboration_presence_leases
  ADD CONSTRAINT collaboration_presence_lease_identity_unique
  UNIQUE (gateway_id, connection_id, session_id, participant_id);

CREATE TABLE collaboration_document_awareness_leases (
  gateway_id UUID NOT NULL,
  connection_id UUID NOT NULL,
  session_id UUID NOT NULL,
  participant_id UUID NOT NULL,
  document_id VARCHAR(128) NOT NULL
    CHECK (document_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]*$'),
  state JSONB NOT NULL CHECK (jsonb_typeof(state) = 'object'),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (gateway_id, connection_id, document_id),
  FOREIGN KEY (gateway_id, connection_id, session_id, participant_id)
    REFERENCES collaboration_presence_leases(gateway_id, connection_id, session_id, participant_id)
    ON DELETE CASCADE
);

CREATE INDEX collaboration_awareness_document_idx
  ON collaboration_document_awareness_leases (session_id, document_id, participant_id, updated_at DESC);

CREATE OR REPLACE FUNCTION collaboration_notify_awareness_lease_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  changed RECORD;
BEGIN
  FOR changed IN
    SELECT DISTINCT session_id, document_id, participant_id, gateway_id FROM old_rows
  LOOP
    PERFORM pg_notify(
      'collaboration_awareness_events',
      json_build_object(
        'sessionId', changed.session_id,
        'documentId', changed.document_id,
        'participantId', changed.participant_id,
        'gatewayId', changed.gateway_id,
        'operation', 'delete'
      )::text
    );
  END LOOP;
  RETURN NULL;
END;
$$;

CREATE TRIGGER collaboration_awareness_lease_delete_notify
AFTER DELETE ON collaboration_document_awareness_leases
REFERENCING OLD TABLE AS old_rows
FOR EACH STATEMENT
EXECUTE FUNCTION collaboration_notify_awareness_lease_delete();
