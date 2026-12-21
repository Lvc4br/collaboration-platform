import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { runMigrations } from "../../packages/persistence/src/migrate.js";
import { PostgresOutboxRepository } from "../../packages/persistence/src/outbox-repository.js";

const connectionString = process.env.COLLABORATION_TEST_DATABASE_URL;
const integration = { skip: !connectionString
  ? "Set COLLABORATION_TEST_DATABASE_URL to run isolated PostgreSQL integration tests."
  : false };

test("PostgreSQL outbox recovers crashed worker leases and preserves per-aggregate order", integration, async (t) => {
  const adminPool = new pg.Pool({ connectionString, max: 2 });
  const schema = "outbox_it_" + randomUUID().replaceAll("-", "");
  let workerAPool;
  let workerBPool;
  let schemaCreated = false;

  try {
    await adminPool.query('CREATE SCHEMA "' + schema + '"');
    schemaCreated = true;
    const options = "-c search_path=" + schema;
    workerAPool = new pg.Pool({ connectionString, max: 2, options });
    workerBPool = new pg.Pool({ connectionString, max: 2, options });
    await runMigrations(workerAPool);

    const workerA = new PostgresOutboxRepository(workerAPool);
    const workerB = new PostgresOutboxRepository(workerBPool);
    const insert = async (eventId, aggregateId, sequence) => {
      await workerAPool.query(
        `INSERT INTO collaboration_event_outbox
          (event_id, event_type, aggregate_id, aggregate_sequence, payload)
         VALUES ($1, 'document.updated', $2, $3, $4::jsonb)`,
        [eventId, aggregateId, sequence, JSON.stringify({ eventId })]
      );
    };

    await insert("aggregate-a-1", "aggregate-a", 1);
    await insert("aggregate-a-2", "aggregate-a", 2);
    await insert("aggregate-b-1", "aggregate-b", 1);

    // Two independent pools model separate server processes. SKIP LOCKED must
    // let worker B claim other aggregates while A holds its first lease.
    const claimedA = await workerA.claim({ workerId: "process-a", limit: 1, leaseMs: 60_000 });
    assert.deepEqual(claimedA.map((event) => event.eventId), ["aggregate-a-1"]);
    const claimedB = await workerB.claim({ workerId: "process-b", limit: 10, leaseMs: 60_000 });
    assert.deepEqual(claimedB.map((event) => event.eventId), ["aggregate-b-1"],
      "the second worker must skip A's locked row and must not overtake aggregate-a sequence 1");

    // Simulate process A crashing: its lease expires without ACK/retry. A fresh
    // process can reclaim that event, but sequence 2 remains blocked.
    await workerAPool.query(
      "UPDATE collaboration_event_outbox SET locked_until = NOW() - INTERVAL '1 second' WHERE event_id = $1",
      ["aggregate-a-1"]
    );
    const recovered = await workerB.claim({ workerId: "process-b-restarted", limit: 10, leaseMs: 60_000 });
    assert.deepEqual(recovered.map((event) => event.eventId), ["aggregate-a-1"],
      "expired work must be recoverable by a different process");
    assert.equal(recovered[0].attempts, 2, "reclaiming after a crash must increment attempts");

    // The process that crashed must not be able to finalize a lease now owned
    // by the restarted worker.
    assert.equal(await workerA.acknowledge({
      workerId: "process-a", eventId: "aggregate-a-1"
    }), false);

    // Once the predecessor is acknowledged, the next sequence becomes eligible.
    assert.equal(await workerB.acknowledge({
      workerId: "process-b-restarted", eventId: "aggregate-a-1"
    }), true);
    const next = await workerA.claim({ workerId: "process-a", limit: 10, leaseMs: 60_000 });
    assert.deepEqual(next.map((event) => event.eventId), ["aggregate-a-2"]);
  } finally {
    await workerAPool?.end();
    await workerBPool?.end();
    if (schemaCreated) await adminPool.query('DROP SCHEMA "' + schema + '" CASCADE');
    await adminPool.end();
  }
});
