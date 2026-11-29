ALTER TABLE collaboration_documents
  ADD COLUMN snapshot_data BYTEA,
  ADD COLUMN snapshot_sequence BIGINT NOT NULL DEFAULT 0
    CHECK (snapshot_sequence >= 0);

ALTER TABLE collaboration_document_updates
  ADD COLUMN sequence BIGSERIAL;

CREATE UNIQUE INDEX collaboration_document_updates_sequence_idx
  ON collaboration_document_updates (session_id, document_id, sequence);
