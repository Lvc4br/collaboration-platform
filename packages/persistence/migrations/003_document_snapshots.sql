ALTER TABLE collaboration_documents
  ADD COLUMN snapshot_data BYTEA CHECK (
    snapshot_data IS NULL OR octet_length(snapshot_data) BETWEEN 1 AND 16777216
  ),
  ADD COLUMN snapshot_sequence BIGINT NOT NULL DEFAULT 0
    CHECK (snapshot_sequence >= 0);

ALTER TABLE collaboration_document_updates
  ADD COLUMN sequence BIGSERIAL;

CREATE UNIQUE INDEX collaboration_document_updates_sequence_idx
  ON collaboration_document_updates (session_id, document_id, sequence);

-- Keep compact idempotency receipts after the binary journal rows are removed.
-- Existing entries use MD5 only for migration compatibility; new receipts use SHA-256.
CREATE TABLE collaboration_document_update_receipts (
  session_id UUID NOT NULL,
  document_id VARCHAR(128) NOT NULL,
  update_id VARCHAR(128) NOT NULL,
  payload_hash CHAR(64) NOT NULL,
  hash_algorithm VARCHAR(8) NOT NULL CHECK (hash_algorithm IN ('md5', 'sha256')),
  sequence BIGINT NOT NULL CHECK (sequence > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (session_id, document_id, update_id),
  FOREIGN KEY (session_id, document_id)
    REFERENCES collaboration_documents(session_id, document_id) ON DELETE CASCADE,
  CHECK (
    (hash_algorithm = 'md5' AND length(trim(payload_hash)) = 32) OR
    (hash_algorithm = 'sha256' AND length(trim(payload_hash)) = 64)
  )
);

INSERT INTO collaboration_document_update_receipts
  (session_id, document_id, update_id, payload_hash, hash_algorithm, sequence)
SELECT session_id, document_id, update_id, md5(encode(update_data, 'hex')), 'md5', sequence
FROM collaboration_document_updates;
