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
