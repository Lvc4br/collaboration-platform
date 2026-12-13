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

  const transport = createUpstashStreamsTransport({
    url: env.UPSTASH_REDIS_REST_URL,
    token: env.UPSTASH_REDIS_REST_TOKEN,
    streamKey: env.UPSTASH_REDIS_STREAM_KEY ?? "collaboration:events",
    pubSubEnabled: true,
    fetchImpl
  });
  let pool;
  try {
    pool = new PoolClass({
      connectionString: env.DATABASE_URL,
      max: 2,
      connectionTimeoutMillis: 5_000,
      idleTimeoutMillis: 10_000,
      application_name: "collaboration-platform-outbox-scheduler"
    });
    await pool.query("SELECT 1");
    await migrate(pool);
    const repository = new PostgresOutboxRepository(pool);
    const workerId = "schedule-" + (executionId ?? randomUUID());
    return await dispatchOutboxBatch({
      repository,
      transport,
      workerId,
      // Keep the claimed batch aligned with the dispatcher's default concurrency
      // so every leased event starts in the same wave.
      limit: 10
    });
  } finally {
    try { await transport.close(); } finally { await pool?.end(); }
  }
}
