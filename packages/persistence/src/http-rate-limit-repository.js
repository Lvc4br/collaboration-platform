const HASH = /^[a-f0-9]{64}$/i;

function validateInput({ bucketHash, limit, windowMs }) {
  if (typeof bucketHash !== "string" || !HASH.test(bucketHash)) {
    throw new TypeError("bucketHash must be a SHA-256 hex digest.");
  }
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10_000) {
    throw new RangeError("limit must be between 1 and 10000.");
  }
  if (!Number.isSafeInteger(windowMs) || windowMs < 1_000 || windowMs > 3_600_000) {
    throw new RangeError("windowMs must be between 1000 and 3600000 milliseconds.");
  }
}

/** PostgreSQL-backed fixed-window HTTP rate limiter shared by all server replicas. */
export class PostgresHttpRateLimiter {
  #operations = 0;

  constructor(pool, { pruneEvery = 256, pruneBatchSize = 500 } = {}) {
    if (!pool || typeof pool.query !== "function") {
      throw new TypeError("A node-postgres compatible pool is required.");
    }
    if (!Number.isSafeInteger(pruneEvery) || pruneEvery < 1 || pruneEvery > 100_000) {
      throw new RangeError("pruneEvery must be between 1 and 100000.");
    }
    if (!Number.isSafeInteger(pruneBatchSize) || pruneBatchSize < 1 || pruneBatchSize > 5_000) {
      throw new RangeError("pruneBatchSize must be between 1 and 5000.");
    }
    this.pool = pool;
    this.pruneEvery = pruneEvery;
    this.pruneBatchSize = pruneBatchSize;
  }

  async consume(input) {
    validateInput(input);
    const result = await this.pool.query(
      `WITH current_window AS (
         SELECT to_timestamp(
           floor(extract(epoch FROM clock_timestamp()) * 1000 / $3) * $3 / 1000
         ) AS window_started_at
       ), consumed AS (
         INSERT INTO collaboration_http_rate_limit_buckets
           (bucket_hash, window_started_at, hit_count, expires_at)
         SELECT $1, current_window.window_started_at, 1,
                current_window.window_started_at + (($3 * 2) * INTERVAL '1 millisecond')
         FROM current_window
         ON CONFLICT (bucket_hash, window_started_at)
         DO UPDATE SET hit_count = collaboration_http_rate_limit_buckets.hit_count + 1,
                       expires_at = EXCLUDED.expires_at
         WHERE collaboration_http_rate_limit_buckets.hit_count < $2
         RETURNING 1
       )
       SELECT EXISTS (SELECT 1 FROM consumed) AS allowed,
              GREATEST(1, CEIL(EXTRACT(EPOCH FROM (
                current_window.window_started_at + ($3 * INTERVAL '1 millisecond') - clock_timestamp()
              ))))::int AS retry_after_seconds
       FROM current_window`,
      [input.bucketHash, input.limit, input.windowMs]
    );
    const row = result.rows[0];
    if (!row) throw new Error("HTTP rate-limit query returned no decision.");

    if (++this.#operations % this.pruneEvery === 0) {
      await this.pool.query(
        `WITH expired AS (
           SELECT ctid FROM collaboration_http_rate_limit_buckets
           WHERE expires_at <= clock_timestamp()
           ORDER BY expires_at ASC
           LIMIT $1
           FOR UPDATE SKIP LOCKED
         )
         DELETE FROM collaboration_http_rate_limit_buckets AS buckets
         USING expired WHERE buckets.ctid = expired.ctid`,
        [this.pruneBatchSize]
      );
    }

    return {
      allowed: row.allowed === true,
      retryAfterSeconds: Math.max(1, Number(row.retry_after_seconds) || 1)
    };
  }
}
