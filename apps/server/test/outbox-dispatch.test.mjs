import test from "node:test";
import assert from "node:assert/strict";
import { runOutboxDispatch } from "../src/outbox-dispatch.js";

const validEnv = {
  COLLABORATION_EVENT_TRANSPORT: "upstash",
  DATABASE_URL: "postgresql://localhost/collaboration",
  UPSTASH_REDIS_REST_URL: "https://example.upstash.io",
  UPSTASH_REDIS_REST_TOKEN: "test-token",
  COLLABORATION_OUTBOX_DISPATCH_SECRET: "dispatch-secret-".repeat(3)
};

test("scheduled outbox dispatcher is a no-op unless Upstash mode is explicitly enabled", async () => {
  let poolCreated = false;
  class UnexpectedPool {
    constructor() { poolCreated = true; }
  }
  assert.deepEqual(await runOutboxDispatch({
    env: { COLLABORATION_EVENT_TRANSPORT: "postgres" },
    PoolClass: UnexpectedPool
  }), { skipped: true, reason: "Upstash event transport is not enabled." });
  assert.equal(poolCreated, false);
});

test("scheduled outbox dispatcher validates configuration before opening PostgreSQL", async () => {
  let poolCreated = false;
  class UnexpectedPool {
    constructor() { poolCreated = true; }
  }
  await assert.rejects(runOutboxDispatch({
    env: { COLLABORATION_EVENT_TRANSPORT: "upstash" },
    PoolClass: UnexpectedPool
  }), /PostgreSQL DATABASE_URL is required/);
  assert.equal(poolCreated, false);

  await assert.rejects(runOutboxDispatch({
    env: { ...validEnv, COLLABORATION_OUTBOX_DISPATCH_SECRET: "short" },
    PoolClass: UnexpectedPool
  }), /at least 32 bytes/);
  assert.equal(poolCreated, false);
});

test("scheduled outbox dispatcher opens a short-lived pool and runs one bounded batch", async () => {
  let poolOptions;
  let poolEnded = false;
  let migrationCalls = 0;
  const queries = [];
  let claimValues;
  class FakePool {
    constructor(options) { poolOptions = options; }
    async query(sql, values) {
      queries.push(sql);
      if (sql.includes("WITH candidates AS")) claimValues = values;
      if (sql === "SELECT 1") return { rows: [{ "?column?": 1 }] };
      if (sql.includes("WITH candidates AS")) return { rows: [] };
      throw new Error("Unexpected SQL query.");
    }
    async end() { poolEnded = true; }
  }

  const result = await runOutboxDispatch({
    env: validEnv,
    PoolClass: FakePool,
    executionId: "schedule-execution-1",
    migrate: async () => { migrationCalls += 1; return []; },
    fetchImpl: async () => { throw new Error("No Redis command is expected for an empty outbox."); }
  });

  assert.deepEqual(result, {
    claimed: 0, published: 0, retried: 0, deadLettered: 0, leaseLost: 0
  });
  assert.equal(poolOptions.max, 2);\n  assert.equal(poolOptions.statement_timeout, 5_000);
  assert.equal(poolOptions.application_name, "collaboration-platform-outbox-scheduler");
  assert.equal(migrationCalls, 1);
  assert.equal(poolEnded, true);
  assert.equal(queries.length, 2);
  assert.ok(queries[1].includes("FOR UPDATE SKIP LOCKED"));
  assert.deepEqual(claimValues, [10, "schedule-schedule-execution-1", 30_000]);
});

test("scheduled dispatcher preserves batch failure when pool cleanup also fails", async () => {
  const dispatchFailure = new Error("outbox claim query failed");
  const poolCloseFailure = new Error("scheduler pool close failed");
  let poolEnded = false;
  class FailingPool {
    async query(sql) {
      if (sql === "SELECT 1") return { rows: [{ "?column?": 1 }] };
      throw dispatchFailure;
    }
    end() {
      poolEnded = true;
      throw poolCloseFailure;
    }
  }

  await assert.rejects(
    runOutboxDispatch({
      env: validEnv,
      PoolClass: FailingPool,
      migrate: async () => [],
      executionId: "schedule-cleanup-failure"
    }),
    (error) => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.cause, dispatchFailure);
      assert.equal(error.errors[0], dispatchFailure);
      assert.equal(error.errors[1].cause, poolCloseFailure);
      return true;
    }
  );
  assert.equal(poolEnded, true, "pool cleanup must still be attempted");
});


test("scheduled dispatcher validates the PostgreSQL statement timeout before opening the pool", async () => {
  let poolCreated = false;
  class UnexpectedPool {
    constructor() { poolCreated = true; }
  }
  await assert.rejects(runOutboxDispatch({
    env: { ...validEnv, COLLABORATION_OUTBOX_DB_STATEMENT_TIMEOUT_MS: "not-a-number" },
    PoolClass: UnexpectedPool,
    migrate: async () => []
  }), /between 100 and 20000/);
  assert.equal(poolCreated, false);

  await assert.rejects(runOutboxDispatch({
    env: { ...validEnv, COLLABORATION_OUTBOX_DB_STATEMENT_TIMEOUT_MS: "25000" },
    PoolClass: UnexpectedPool,
    migrate: async () => []
  }), /between 100 and 20000/);
  assert.equal(poolCreated, false);
});
