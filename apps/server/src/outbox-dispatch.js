import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import {
  createUpstashStreamsTransport,
  dispatchOutboxBatch,
  PostgresOutboxRepository,
  runMigrations
} from "../../../packages/persistence/src/index.js";

/**
 * Dispatch one durable outbox batch from a short-lived scheduled invocation.
 * The scheduled worker does not start a realtime gateway or hold LISTEN sockets.
 */
export async function runOutboxDispatch({
  env = process.env,
  PoolClass = Pool,
  fetchImpl = fetch,
  migrate = runMigrations,
  executionId
} = {}) {
  if ((env.COLLABORATION_EVENT_TRANSPORT ?? "postgres") !== "upstash") {
    return { skipped: true, reason: "Upstash event transport is not enabled." };
  }
  if (!env.DATABASE_URL ||
      (!env.DATABASE_URL.startsWith("postgres://") && !env.DATABASE_URL.startsWith("postgresql://"))) {
    throw new Error("A PostgreSQL DATABASE_URL is required for scheduled outbox dispatch.");
  }
  if (!env.UPSTASH_REDIS_REST_URL || !env.UPSTASH_REDIS_REST_TOKEN) {
    throw new Error("UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN are required.");
  }
  if (typeof env.COLLABORATION_OUTBOX_DISPATCH_SECRET !== "string" ||
      Buffer.byteLength(env.COLLABORATION_OUTBOX_DISPATCH_SECRET) < 32) {
    throw new Error("COLLABORATION_OUTBOX_DISPATCH_SECRET must contain at least 32 bytes.");
  }
  if (executionId !== undefined &&
      (typeof executionId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,100}$/.test(executionId))) {
    throw new TypeError("executionId must be a safe schedule execution identifier.");
  }

  const statementTimeoutRaw = env.COLLABORATION_OUTBOX_DB_STATEMENT_TIMEOUT_MS ?? "5000";
  const statementTimeoutMs = Number(statementTimeoutRaw);
  if (!/^[0-9]+$/.test(String(statementTimeoutRaw)) ||
      !Number.isSafeInteger(statementTimeoutMs) || statementTimeoutMs < 100 || statementTimeoutMs > 20_000) {
    throw new RangeError("COLLABORATION_OUTBOX_DB_STATEMENT_TIMEOUT_MS must be an integer between 100 and 20000.");
  }

  const transport = createUpstashStreamsTransport({
    url: env.UPSTASH_REDIS_REST_URL,
    token: env.UPSTASH_REDIS_REST_TOKEN,
    streamKey: env.UPSTASH_REDIS_STREAM_KEY ?? "collaboration:events",
    pubSubEnabled: true,
    fetchImpl
  });
  let pool;
  let result;
  let dispatchError;
  try {
    pool = new PoolClass({
      connectionString: env.DATABASE_URL,
      max: 2,
      connectionTimeoutMillis: 5_000,
      idleTimeoutMillis: 10_000,
      // node-postgres applies this as PostgreSQL statement_timeout on each connection.
      // Keep DB finalization bounded well inside the 30s default outbox lease.
      statement_timeout: statementTimeoutMs,
      application_name: "collaboration-platform-outbox-scheduler"
    });
    await pool.query("SELECT 1");
    await migrate(pool);
    const repository = new PostgresOutboxRepository(pool);
    const workerId = "schedule-" + (executionId ?? randomUUID());
    result = await dispatchOutboxBatch({
      repository,
      transport,
      workerId,
      // Keep the claimed batch aligned with the dispatcher's default concurrency
      // so every leased event starts in the same wave.
      limit: 10
    });
  } catch (error) {
    dispatchError = error;
  }

  const cleanupResults = await Promise.allSettled([
    { name: "scheduled event transport", close: () => transport.close() },
    { name: "scheduled PostgreSQL pool", close: () => pool?.end() }
  ].map(async ({ name, close }) => {
    try {
      await close();
    } catch (error) {
      throw new Error(`Failed to close ${name}.`, { cause: error });
    }
  }));
  const cleanupFailures = cleanupResults
    .filter((result) => result.status === "rejected")
    .map((result) => result.reason);
  if (dispatchError && cleanupFailures.length) {
    throw new AggregateError(
      [dispatchError, ...cleanupFailures],
      "Scheduled outbox dispatch failed and one or more cleanup steps also failed.",
      { cause: dispatchError }
    );
  }
  if (dispatchError) throw dispatchError;
  if (cleanupFailures.length === 1) throw cleanupFailures[0];
  if (cleanupFailures.length > 1) {
    throw new AggregateError(cleanupFailures, "One or more scheduled outbox resources failed to close.");
  }
  return result;
}
