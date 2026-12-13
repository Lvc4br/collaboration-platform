const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function validateWorkerId(workerId) {
  if (typeof workerId !== "string" || !SAFE_ID.test(workerId)) {
    throw new TypeError("workerId must be a safe identifier.");
  }
}

function validateLimit(limit) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
    throw new RangeError("limit must be an integer between 1 and 500.");
  }
}

function validateDuration(value, name, maximum = 300_000) {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new RangeError(name + " must be a positive safe integer within its limit.");
  }
}

export class PostgresOutboxRepository {
  constructor(pool) {
    if (!pool || typeof pool.query !== "function") {
      throw new TypeError("A node-postgres compatible query pool is required.");
    }
    this.pool = pool;
  }

  async claim({ workerId, limit = 50, leaseMs = 30_000 } = {}) {
    validateWorkerId(workerId);
    validateLimit(limit);
    validateDuration(leaseMs, "leaseMs");
    const result = await this.pool.query(
      `WITH candidates AS (
         SELECT outbox_id
         FROM collaboration_event_outbox
         WHERE published_at IS NULL
           AND dead_lettered_at IS NULL
           AND available_at <= NOW()
           AND (locked_until IS NULL OR locked_until <= NOW())
           AND NOT EXISTS (
             SELECT 1
             FROM collaboration_event_outbox AS earlier
             WHERE earlier.aggregate_id = collaboration_event_outbox.aggregate_id
               AND earlier.aggregate_sequence < collaboration_event_outbox.aggregate_sequence
               AND earlier.published_at IS NULL
           )
         ORDER BY outbox_id
         LIMIT $1
         FOR UPDATE SKIP LOCKED
       )
       UPDATE collaboration_event_outbox AS outbox
       SET locked_by = $2,
           locked_until = NOW() + ($3 * INTERVAL '1 millisecond'),
           attempts = attempts + 1
       FROM candidates
       WHERE outbox.outbox_id = candidates.outbox_id
       RETURNING outbox.outbox_id, outbox.event_id, outbox.event_type,
         outbox.aggregate_id, outbox.aggregate_sequence, outbox.payload,
         outbox.attempts`,
      [limit, workerId, leaseMs]
    );
    return result.rows.map((row) => ({
      outboxId: Number(row.outbox_id),
      eventId: row.event_id,
      type: row.event_type,
      aggregateId: row.aggregate_id,
      sequence: Number(row.aggregate_sequence),
      payload: row.payload,
      attempts: Number(row.attempts)
    }));
  }

  async acknowledge({ workerId, eventId } = {}) {
    validateWorkerId(workerId);
    if (typeof eventId !== "string" || !eventId) throw new TypeError("eventId is required.");
    const result = await this.pool.query(
      `UPDATE collaboration_event_outbox
       SET published_at = NOW(), locked_by = NULL, locked_until = NULL, last_error = NULL
       WHERE event_id = $1 AND locked_by = $2 AND locked_until > NOW()
         AND published_at IS NULL
       RETURNING event_id`,
      [eventId, workerId]
    );
    return result.rowCount === 1;
  }

  async retry({ workerId, eventId, delayMs, error, maxAttempts = 12 } = {}) {
    validateWorkerId(workerId);
    if (typeof eventId !== "string" || !eventId) throw new TypeError("eventId is required.");
    validateDuration(delayMs, "delayMs", 3_600_000);
    if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 100) {
      throw new RangeError("maxAttempts must be an integer between 1 and 100.");
    }
    const message = String(error?.message ?? error ?? "Unknown publish error").slice(0, 2_000);
    const result = await this.pool.query(
      `UPDATE collaboration_event_outbox
       SET locked_by = NULL,
           locked_until = NULL,
           available_at = CASE WHEN attempts >= $4 THEN available_at
             ELSE NOW() + ($3 * INTERVAL '1 millisecond') END,
           dead_lettered_at = CASE WHEN attempts >= $4 THEN NOW() ELSE NULL END,
           last_error = $5
       WHERE event_id = $1 AND locked_by = $2 AND locked_until > NOW()
         AND published_at IS NULL
       RETURNING dead_lettered_at`,
      [eventId, workerId, delayMs, maxAttempts, message]
    );
    if (result.rowCount !== 1) return false;
    return { scheduled: result.rows[0].dead_lettered_at == null, deadLettered: result.rows[0].dead_lettered_at != null };
  }
}

export async function dispatchOutboxBatch({
  repository,
  transport,
  workerId,
  limit = 50,
  leaseMs = 30_000,
  maxAttempts = 12,
  baseRetryMs = 1_000,
  maxRetryMs = 60_000,
  concurrency = 10
} = {}) {
  if (!repository || typeof repository.claim !== "function" ||
      typeof repository.acknowledge !== "function" || typeof repository.retry !== "function") {
    throw new TypeError("A compatible outbox repository is required.");
  }
  if (!transport || typeof transport.publish !== "function") {
    throw new TypeError("A compatible event transport is required.");
  }
  validateWorkerId(workerId);
  validateLimit(limit);
  validateDuration(leaseMs, "leaseMs");
  validateDuration(baseRetryMs, "baseRetryMs", 3_600_000);
  validateDuration(maxRetryMs, "maxRetryMs", 3_600_000);
  validateLimit(concurrency);
  if (maxRetryMs < baseRetryMs) throw new RangeError("maxRetryMs must be >= baseRetryMs.");
  const events = await repository.claim({ workerId, limit, leaseMs });
  const summary = { claimed: events.length, published: 0, retried: 0, deadLettered: 0, leaseLost: 0 };

  // The claim query exposes at most the earliest unpublished event per
  // aggregate. Process different aggregates concurrently, but in bounded
  // batches so a large claim does not consume its lease in serial network I/O.
  for (let offset = 0; offset < events.length; offset += concurrency) {
    const batch = events.slice(offset, offset + concurrency);
    const settled = await Promise.allSettled(batch.map(async (event) => {
      try {
        await transport.publish({
          eventId: event.eventId,
          type: event.type,
          aggregateId: event.aggregateId,
          sequence: event.sequence,
          payload: event.payload
        });
        if (await repository.acknowledge({ workerId, eventId: event.eventId })) summary.published += 1;
        else summary.leaseLost += 1;
      } catch (error) {
        const exponential = Math.min(maxRetryMs, baseRetryMs * (2 ** Math.min(event.attempts - 1, 20)));
        const jittered = Math.max(1, Math.floor(exponential * (0.5 + Math.random() * 0.5)));
        const result = await repository.retry({
          workerId, eventId: event.eventId, delayMs: jittered, error, maxAttempts
        });
        if (result?.deadLettered) summary.deadLettered += 1;
        else if (result?.scheduled) summary.retried += 1;
        else summary.leaseLost += 1;
      }
    }));
    // Wait for every in-flight event before allowing the caller to close the
    // transport and database pool. A failed retry/ack must not abandon siblings.
    const failures = settled
      .filter((result) => result.status === "rejected")
      .map((result) => result.reason);
    if (failures.length) {
      throw new AggregateError(failures, "One or more outbox events could not be finalized.");
    }
  }
  return summary;
}
