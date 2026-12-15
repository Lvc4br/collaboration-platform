CREATE TABLE collaboration_realtime_rate_limit_buckets (
  session_id UUID NOT NULL,
  participant_id UUID NOT NULL,
  event_type VARCHAR(64) NOT NULL
    CHECK (event_type IN (
      'presence.update',
      'document.open',
      'document.sync.request',
      'document.update',
      'document.awareness',
      'document.close',
      'document.transfer.start',
      'document.transfer.chunk',
      'document.transfer.control'
    )),
  window_started_at TIMESTAMPTZ NOT NULL,
  hit_count INTEGER NOT NULL CHECK (hit_count BETWEEN 1 AND 10000),
  expires_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (session_id, participant_id, event_type, window_started_at),
  FOREIGN KEY (session_id, participant_id)
    REFERENCES session_participants(session_id, id)
    ON DELETE CASCADE
);

CREATE INDEX collaboration_realtime_rate_limit_expiry_idx
  ON collaboration_realtime_rate_limit_buckets (expires_at);
