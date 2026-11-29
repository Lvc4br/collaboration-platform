CREATE TABLE collaboration_documents (
  session_id UUID NOT NULL REFERENCES collaboration_sessions(id) ON DELETE CASCADE,
  document_id VARCHAR(128) NOT NULL CHECK (document_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]*$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (session_id, document_id)
);

CREATE TABLE collaboration_document_updates (
  session_id UUID NOT NULL,
  document_id VARCHAR(128) NOT NULL,
  update_id VARCHAR(128) NOT NULL,
  update_data BYTEA NOT NULL CHECK (octet_length(update_data) BETWEEN 1 AND 65536),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (session_id, document_id, update_id),
  FOREIGN KEY (session_id, document_id)
    REFERENCES collaboration_documents(session_id, document_id) ON DELETE CASCADE
);

CREATE INDEX collaboration_document_updates_replay_idx
  ON collaboration_document_updates (session_id, document_id, created_at, update_id);
