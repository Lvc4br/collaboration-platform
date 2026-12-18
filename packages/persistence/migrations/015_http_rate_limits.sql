CREATE TABLE collaboration_http_rate_limit_buckets (
  bucket_hash CHAR(64) NOT NULL,
  window_started_at TIMESTAMPTZ NOT NULL,
  hit_count INTEGER NOT NULL CHECK (hit_count BETWEEN 1 AND 10000),
  expires_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (bucket_hash, window_started_at)
);

CREATE INDEX collaboration_http_rate_limit_expiry_idx
  ON collaboration_http_rate_limit_buckets (expires_at);
