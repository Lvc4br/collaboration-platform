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

    // Exercise retry exhaustion and audited replay against PostgreSQL itself.
    // The dead-lettered predecessor must continue blocking its aggregate tail.
    await insert("aggregate-c-1", "aggregate-c", 1);
    await insert("aggregate-c-2", "aggregate-c", 2);
    const firstAttempt = await workerA.claim({ workerId: "retry-worker", limit: 1, leaseMs: 60_000 });
    assert.deepEqual(firstAttempt.map((event) => event.eventId), ["aggregate-c-1"]);
    assert.deepEqual(await workerA.retry({
      workerId: "retry-worker",
      eventId: "aggregate-c-1",
      delayMs: 60_000,
      error: new Error("temporary transport failure"),
      maxAttempts: 2
    }), { scheduled: true, deadLettered: false });

    // Move the scheduled retry into the eligible window without relying on
    // wall-clock sleeps; the repository still performs the real claim/update.
    await workerAPool.query(
      "UPDATE collaboration_event_outbox SET available_at = NOW() - INTERVAL '1 second' WHERE event_id = $1",
      ["aggregate-c-1"]
    );
    const secondAttempt = await workerB.claim({ workerId: "retry-worker-2", limit: 10, leaseMs: 60_000 });
    assert.deepEqual(secondAttempt.map((event) => event.eventId), ["aggregate-c-1"]);
    assert.equal(secondAttempt[0].attempts, 2);
    assert.deepEqual(await workerB.retry({
      workerId: "retry-worker-2",
      eventId: "aggregate-c-1",
      delayMs: 1_000,
      error: "retry budget exhausted",
      maxAttempts: 2
    }), { scheduled: false, deadLettered: true });

    const deadLetters = await workerA.listDeadLetters({ limit: 10 });
    assert.equal(deadLetters.some((event) =>
      event.eventId === "aggregate-c-1" && event.attempts === 2), true);
    assert.deepEqual(await workerA.claim({
      workerId: "successor-check", limit: 10, leaseMs: 60_000
    }), [], "a dead-lettered unpublished predecessor must block sequence 2");

    const replay = await workerB.replayDeadLetter({
      eventId: "aggregate-c-1",
      operatorLabel: "integration-test",
      reason: "Validate audited replay in PostgreSQL"
    });
    assert.deepEqual(replay, {
      replayed: true, eventId: "aggregate-c-1", previousAttempts: 2
    });
    const audit = await workerAPool.query(
      `SELECT action, operator_label, reason, previous_attempts
       FROM collaboration_event_outbox_audit WHERE event_id = $1`,
      ["aggregate-c-1"]
    );
    assert.equal(audit.rowCount, 1);
    assert.deepEqual(audit.rows[0], {
      action: "replay",
      operator_label: "integration-test",
      reason: "Validate audited replay in PostgreSQL",
      previous_attempts: 2
    });

    const replayed = await workerA.claim({ workerId: "replay-worker", limit: 10, leaseMs: 60_000 });
    assert.deepEqual(replayed.map((event) => event.eventId), ["aggregate-c-1"]);
    assert.equal(replayed[0].attempts, 1, "replay resets attempts before the next claim");
    assert.equal(await workerA.acknowledge({
      workerId: "replay-worker", eventId: "aggregate-c-1"
    }), true);
    const afterReplay = await workerB.claim({
      workerId: "successor-check", limit: 10, leaseMs: 60_000
    });
    assert.deepEqual(afterReplay.map((event) => event.eventId), ["aggregate-c-2"]);
  } finally {
    await workerAPool?.end();
    await workerBPool?.end();
    if (schemaCreated) await adminPool.query('DROP SCHEMA "' + schema + '" CASCADE');
    await adminPool.end();
  }
});
