import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { runMigrations } from "../../packages/persistence/src/migrate.js";
import { PostgresHttpRateLimiter } from "../../packages/persistence/src/http-rate-limit-repository.js";

const connectionString = process.env.COLLABORATION_TEST_DATABASE_URL;
const integration = {
  skip: !connectionString
    ? "Set COLLABORATION_TEST_DATABASE_URL to run isolated PostgreSQL integration tests."
    : false
};

test("PostgreSQL HTTP rate limits are atomic and shared across independent server pools", integration, async () => {
  const adminPool = new pg.Pool({ connectionString, max: 2 });
  const schema = "http_rl_it_" + randomUUID().replaceAll("-", "");
  let poolA;
  let poolB;
  let schemaCreated = false;

  try {
    await adminPool.query('CREATE SCHEMA "' + schema + '"');
    schemaCreated = true;
    const options = "-c search_path=" + schema;
    poolA = new pg.Pool({ connectionString, max: 4, options });
    poolB = new pg.Pool({ connectionString, max: 4, options });
    await runMigrations(poolA);

    const limiterA = new PostgresHttpRateLimiter(poolA, { pruneEvery: 100_000 });
    const limiterB = new PostgresHttpRateLimiter(poolB, { pruneEvery: 100_000 });
    const bucketHash = "a".repeat(64);
    const limit = 7;
    const windowMs = 3_600_000;

    // Simulate concurrent requests reaching two independent server replicas.
    const decisions = await Promise.all(Array.from({ length: 24 }, (_, index) =>
      (index % 2 === 0 ? limiterA : limiterB).consume({ bucketHash, limit, windowMs })
    ));
    const allowed = decisions.filter((decision) => decision.allowed);
    const rejected = decisions.filter((decision) => !decision.allowed);

    assert.equal(allowed.length, limit,
      "the database must admit exactly the configured budget across both pools");
    assert.equal(rejected.length, 24 - limit,
      "concurrent requests beyond the shared budget must be rejected");
    assert.ok(rejected.every((decision) => decision.retryAfterSeconds >= 1),
      "rejected requests must receive a positive retry-after value");

    const stored = await poolA.query(
      "SELECT hit_count FROM collaboration_http_rate_limit_buckets WHERE bucket_hash = $1",
      [bucketHash]
    );
    assert.equal(stored.rowCount, 1);
    assert.equal(stored.rows[0].hit_count, limit,
      "rejected requests must not increment the persisted counter");

    const independentBucket = await limiterB.consume({
      bucketHash: "b".repeat(64), limit: 1, windowMs
    });
    assert.equal(independentBucket.allowed, true,
      "a different hashed identity must have an independent budget");
  } finally {
    await poolA?.end();
    await poolB?.end();
    if (schemaCreated) await adminPool.query('DROP SCHEMA "' + schema + '" CASCADE');
    await adminPool.end();
  }
});
