import test from "node:test";
import assert from "node:assert/strict";
import { PostgresOutboxRepository, dispatchOutboxBatch } from "../src/outbox-repository.js";

test("Postgres outbox claims with SKIP LOCKED and returns normalized events", async () => {
  let call;
  const repository = new PostgresOutboxRepository({
    async query(sql, values) {
      call = { sql, values };
      return { rows: [{
        outbox_id: "7", event_id: "document.updated:s:d:u1", event_type: "document.updated",
        aggregate_id: "s:d", aggregate_sequence: "3", payload: { sessionId: "s" }, attempts: 1,
        lease_token: "11111111-1111-4111-8111-111111111111"
      }] };
    }
  });
  const events = await repository.claim({ workerId: "gateway-a", limit: 10, leaseMs: 5_000 });
  assert.match(call.sql, /FOR UPDATE SKIP LOCKED/);
  assert.match(call.sql, /NOT EXISTS\s*\([\s\S]*earlier\.aggregate_sequence < collaboration_event_outbox\.aggregate_sequence[\s\S]*earlier\.published_at IS NULL/);
  // Dead-lettered earlier events remain unpublished and intentionally block this aggregate.
  assert.match(call.sql, /locked_by = \$2/);
  assert.deepEqual(call.values.slice(0, 3), [10, "gateway-a", 5_000]);
  assert.match(call.values[3], /^[0-9a-f-]{36}$/i);
  assert.deepEqual(events, [{
    outboxId: 7, eventId: "document.updated:s:d:u1", type: "document.updated",
    aggregateId: "s:d", sequence: 3, payload: { sessionId: "s" }, attempts: 1,
    leaseToken: "11111111-1111-4111-8111-111111111111"
  }]);
});

test("each outbox claim request receives a fresh lease fencing token", async () => {
  const claimTokens = [];
  const repository = new PostgresOutboxRepository({
    async query(_sql, values) {
      claimTokens.push(values[3]);
      return { rows: [] };
    }
  });
  await repository.claim({ workerId: "gateway-a", limit: 5, leaseMs: 5_000 });
  await repository.claim({ workerId: "gateway-a", limit: 5, leaseMs: 5_000 });
  assert.equal(claimTokens.length, 2);
  assert.match(claimTokens[0], /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  assert.match(claimTokens[1], /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  assert.notEqual(claimTokens[0], claimTokens[1],
    "a reclaimed lease must not reuse the previous claim's fencing token");
});

test("outbox acknowledge and retry require current lease ownership", async () => {
  const calls = [];
  const repository = new PostgresOutboxRepository({
    async query(sql, values) {
      calls.push({ sql, values });
      if (sql.includes("RETURNING dead_lettered_at")) return { rows: [{ dead_lettered_at: null }], rowCount: 1 };
      return { rows: [], rowCount: 1 };
    }
  });
  assert.equal(await repository.acknowledge({ workerId: "gateway-a", eventId: "event-1", leaseToken: "11111111-1111-4111-8111-111111111111" }), true);
  assert.deepEqual(await repository.retry({
    workerId: "gateway-a", eventId: "event-2", leaseToken: "22222222-2222-4222-8222-222222222222", delayMs: 1_000, error: new Error("offline")
  }), { scheduled: true, deadLettered: false });
  assert.ok(calls.every((call) => call.sql.includes("locked_by = $2") && call.sql.includes("lease_token =") && call.sql.includes("locked_until > NOW()")));
  assert.equal(calls[0].values[0], "event-1");
  assert.equal(calls[1].values[4], "offline");
  assert.equal(calls[0].values[2], "11111111-1111-4111-8111-111111111111");
  assert.equal(calls[1].values[5], "22222222-2222-4222-8222-222222222222");
});

test("stale attempt cannot finalize a renewed lease held by the same worker identity", async () => {
  const calls = [];
  const repository = new PostgresOutboxRepository({
    async query(sql, values) {
      calls.push({ sql, values });
      return { rows: [], rowCount: 0 };
    }
  });

  // The same worker identity has reclaimed the row with a fresh lease token.
  // A delayed first attempt must not finalize that newer lease.
  assert.equal(await repository.acknowledge({
    workerId: "gateway-a", eventId: "event-reclaimed", leaseToken: "11111111-1111-4111-8111-111111111111"
  }), false);
  assert.equal(await repository.retry({
    workerId: "gateway-a", eventId: "event-reclaimed",
    leaseToken: "11111111-1111-4111-8111-111111111111", delayMs: 1_000, error: new Error("stale publisher")
  }), false);

  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.match(call.sql, /locked_by = \$2 AND lease_token = \$3 AND locked_until > NOW\(\)/);
    assert.equal(call.values[1], "gateway-a");
    assert.equal(call.values[2], "11111111-1111-4111-8111-111111111111");
  }
});

test("outbox marks an event dead-lettered after its final failed attempt", async () => {
  const repository = new PostgresOutboxRepository({
    async query() {
      return { rows: [{ dead_lettered_at: new Date() }], rowCount: 1 };
    }
  });
  assert.deepEqual(await repository.retry({
    workerId: "gateway-a", eventId: "event-1", leaseToken: "88888888-8888-4888-8888-888888888888", delayMs: 1_000,
    error: "still offline", maxAttempts: 3
  }), { scheduled: false, deadLettered: true });
});

test("dispatcher publishes and acknowledges claimed events", async () => {
  const published = [];
  const acknowledgements = [];
  let claimCount = 0;
  const repository = {
    async claim() {
      claimCount += 1;
      if (claimCount > 1) return [];
      return [{
        eventId: "event-1", type: "document.updated", aggregateId: "s:d",
        sequence: 2, payload: { documentId: "d" }, attempts: 1,
        leaseToken: "33333333-3333-4333-8333-333333333333"
      }];
    },
    async acknowledge(input) { acknowledgements.push(input); return true; },
    async retry() { assert.fail("unexpected retry"); }
  };
  const summary = await dispatchOutboxBatch({
    repository,
    transport: { async publish(event) { published.push(event); } },
    workerId: "gateway-a"
  });
  assert.deepEqual(summary, { claimed: 1, published: 1, retried: 0, deadLettered: 0, leaseLost: 0 });
  assert.deepEqual(published[0], {
    eventId: "event-1", type: "document.updated", aggregateId: "s:d",
    sequence: 2, payload: { documentId: "d" }
  });
  assert.deepEqual(acknowledgements, [{ workerId: "gateway-a", eventId: "event-1", leaseToken: "33333333-3333-4333-8333-333333333333" }]);
});

test("dispatcher preserves event identity when publish succeeds but the outbox lease is lost", async () => {
  const event = {
    eventId: "presence.changed:stable-retry-id",
    type: "presence.changed",
    aggregateId: "presence:participant",
    sequence: 9,
    payload: { sessionId: "session", participantId: "participant", change: "expired" },
    attempts: 1,
    leaseToken: "44444444-4444-4444-8444-444444444444"
  };
  const published = [];
  let claims = 0;
  let acknowledgements = 0;
  const repository = {
    async claim() {
      claims += 1;
      return claims <= 2 ? [{ ...event }] : [];
    },
    async acknowledge() {
      acknowledgements += 1;
      return false;
    },
    async retry() {
      assert.fail("a lost acknowledgement lease must not mutate a lease now owned by another worker");
    }
  };
  const transport = {
    async publish(input) {
      published.push(input);
      return { accepted: true, eventId: input.eventId };
    }
  };

  const first = await dispatchOutboxBatch({ repository, transport, workerId: "gateway-a" });
  const second = await dispatchOutboxBatch({ repository, transport, workerId: "gateway-b" });

  assert.equal(first.leaseLost, 1);
  assert.equal(second.leaseLost, 1);
  assert.equal(acknowledgements, 2);
  assert.equal(published.length, 2);
  assert.equal(published[0].eventId, event.eventId);
  assert.equal(published[1].eventId, event.eventId,
    "at-least-once redelivery must retain the durable event ID for consumer deduplication");
  assert.deepEqual(published[0], published[1]);
});

test("dispatcher publishes distinct aggregate events with bounded concurrency", async () => {
  let active = 0;
  let maximumActive = 0;
  let nextEvent = 0;
  const repository = {
    async claim({ limit }) {
      const start = nextEvent;
      nextEvent = Math.min(5, nextEvent + limit);
      return Array.from({ length: nextEvent - start }, (_, offset) => {
        const index = start + offset;
        return {
          eventId: "event-" + index,
          type: "document.updated",
          aggregateId: "aggregate-" + index,
          sequence: 1,
          payload: {},
          attempts: 1,
          leaseToken: "55555555-5555-4555-8555-555555555555"
        };
      });
    },
    async acknowledge() { return true; },
    async retry() { assert.fail("unexpected retry"); }
  };
  const summary = await dispatchOutboxBatch({
    repository,
    transport: {
      async publish() {
        active += 1;
        maximumActive = Math.max(maximumActive, active);
        await new Promise((resolve) => setTimeout(resolve, 10));
        active -= 1;
      }
    },
    workerId: "gateway-bounded",
    concurrency: 2
  });
  assert.equal(maximumActive, 2, "independent aggregates should publish concurrently");
  assert.equal(active, 0);
  assert.deepEqual(summary, {
    claimed: 5, published: 5, retried: 0, deadLettered: 0, leaseLost: 0
  });
  await assert.rejects(dispatchOutboxBatch({
    repository, transport: { async publish() {} },
    workerId: "gateway-bounded", concurrency: 0
  }), /limit/);
});

test("dispatcher does not reserve later outbox events until the active lease batch finishes", async () => {
  const claimSizes = [];
  let nextEvent = 0;
  let active = 0;
  let maximumActive = 0;
  const repository = {
    async claim({ limit }) {
      assert.equal(active, 0, "the previous lease batch must finish before the next claim");
      claimSizes.push(limit);
      const start = nextEvent;
      nextEvent = Math.min(5, nextEvent + limit);
      return Array.from({ length: nextEvent - start }, (_, offset) => ({
        eventId: "lease-event-" + (start + offset),
        type: "document.updated",
        aggregateId: "aggregate-" + (start + offset),
        sequence: 1,
        payload: {},
        attempts: 1,
        leaseToken: "66666666-6666-4666-8666-666666666666"
      }));
    },
    async acknowledge() { return true; },
    async retry() { assert.fail("unexpected retry"); }
  };
  const summary = await dispatchOutboxBatch({
    repository,
    transport: {
      async publish() {
        active += 1;
        maximumActive = Math.max(maximumActive, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
      }
    },
    workerId: "lease-batches",
    limit: 5,
    concurrency: 2,
    leaseMs: 1_000
  });
  assert.deepEqual(claimSizes, [2, 2, 1]);
  assert.equal(maximumActive, 2);
  assert.equal(active, 0);
  assert.deepEqual(summary, {
    claimed: 5, published: 5, retried: 0, deadLettered: 0, leaseLost: 0
  });
});


test("dispatcher schedules retry after transport failure and records dead letters", async () => {
  const retryCalls = [];
  const repository = {
    async claim() {
      return [{ eventId: "event-2", type: "document.updated", aggregateId: "s:d", sequence: 3, payload: {}, attempts: 2, leaseToken: "77777777-7777-4777-8777-777777777777" }];
    },
    async acknowledge() { assert.fail("failed publish must not be acknowledged"); },
    async retry(input) { retryCalls.push(input); return { scheduled: false, deadLettered: true }; }
  };
  const summary = await dispatchOutboxBatch({
    repository, transport: { async publish() { throw new Error("transport unavailable"); } },
    workerId: "gateway-a", baseRetryMs: 100, maxRetryMs: 1_000
  });
  assert.deepEqual(summary, { claimed: 1, published: 0, retried: 0, deadLettered: 1, leaseLost: 0 });
  assert.equal(retryCalls[0].workerId, "gateway-a");
  assert.equal(retryCalls[0].leaseToken, "77777777-7777-4777-8777-777777777777");
  assert.equal(retryCalls[0].eventId, "event-2");
  assert.equal(retryCalls[0].error.message, "transport unavailable");
  assert.ok(retryCalls[0].delayMs >= 1 && retryCalls[0].delayMs <= 200);
});

test("outbox validates worker IDs, limits, and lease durations", async () => {
  const repository = new PostgresOutboxRepository({ async query() { return { rows: [] }; } });
  await assert.rejects(repository.claim({ workerId: "bad worker" }), /workerId/);
  await assert.rejects(repository.claim({ workerId: "worker", limit: 0 }), /limit/);
  await assert.rejects(repository.claim({ workerId: "worker", leaseMs: 0 }), /leaseMs/);
});

test("dispatcher waits for sibling events before propagating a retry persistence failure", async () => {
  let siblingAcknowledged = false;
  const repository = {
    async claim() {
      return [
        { eventId: "event-fails", type: "document.updated", aggregateId: "a", sequence: 1, payload: {}, attempts: 1, leaseToken: "99999999-9999-4999-8999-999999999999" },
        { eventId: "event-sibling", type: "document.updated", aggregateId: "b", sequence: 1, payload: {}, attempts: 1, leaseToken: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }
      ];
    },
    async acknowledge({ eventId }) {
      if (eventId === "event-sibling") siblingAcknowledged = true;
      return true;
    },
    async retry() { throw new Error("database unavailable during retry"); }
  };
  await assert.rejects(dispatchOutboxBatch({
    repository,
    transport: {
      async publish({ eventId }) {
        if (eventId === "event-fails") throw new Error("transport unavailable");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    },
    workerId: "gateway-settle",
    concurrency: 2
  }), /could not be finalized/);
  assert.equal(siblingAcknowledged, true, "the sibling must finish before dispatch rejects");
});

test("dead-letter inspection returns bounded metadata without payloads", async () => {
  let query;
  const repository = new PostgresOutboxRepository({
    async query(sql, values) {
      query = { sql, values };
      return { rows: [{ event_id: "event-dead", event_type: "document.updated", aggregate_id: "doc:1", aggregate_sequence: "4", attempts: 12, dead_lettered_at: new Date(0), created_at: new Date(0) }] };
    }
  });
  const result = await repository.listDeadLetters({ limit: 500 });
  assert.deepEqual(query.values, [100]);
  assert.match(query.sql, /dead_lettered_at IS NOT NULL/);
  assert.equal("payload" in result[0], false);
  assert.equal(result[0].eventId, "event-dead");
});

test("dead-letter replay is transactionally audited and resets retry state", async () => {
  const calls = [];
  const client = {
    async query(sql, values) {
      calls.push({ sql, values });
      if (sql.includes("SELECT outbox_id, attempts")) return { rowCount: 1, rows: [{ outbox_id: "9", attempts: 12 }] };
      return { rowCount: 1, rows: [] };
    },
    release() { calls.push({ sql: "RELEASE" }); }
  };
  const repository = new PostgresOutboxRepository({
    async query() { throw new Error("pool.query must not be used"); },
    async connect() { return client; }
  });
  const result = await repository.replayDeadLetter({
    eventId: "event-dead", operatorLabel: "luca", reason: "Reviewed upstream fix and approved replay."
  });
  assert.deepEqual(result, { replayed: true, eventId: "event-dead", previousAttempts: 12 });
  assert.equal(calls[0].sql, "BEGIN");
  assert.match(calls[2].sql, /INSERT INTO collaboration_event_outbox_audit/);
  assert.match(calls[3].sql, /attempts = 0/);
  assert.equal(calls[4].sql, "COMMIT");
  assert.equal(calls[5].sql, "RELEASE");
});

test("dead-letter replay rejects missing audit context", async () => {
  const repository = new PostgresOutboxRepository({
    async query() { return { rows: [] }; },
    async connect() { throw new Error("must validate before connecting"); }
  });
  await assert.rejects(repository.replayDeadLetter({ eventId: "event", operatorLabel: "ops", reason: "no" }), /reason/);
});


test("dead-letter replay rolls back when audit insertion fails", async () => {
  const calls = [];
  const client = {
    async query(sql) {
      calls.push(sql);
      if (sql.includes("SELECT outbox_id, attempts")) return { rowCount: 1, rows: [{ outbox_id: "9", attempts: 12 }] };
      if (sql.includes("INSERT INTO collaboration_event_outbox_audit")) throw new Error("audit storage unavailable");
      return { rowCount: 0, rows: [] };
    },
    release() {}
  };
  const repository = new PostgresOutboxRepository({
    async query() { throw new Error("pool.query must not be used"); },
    async connect() { return client; }
  });
  await assert.rejects(repository.replayDeadLetter({
    eventId: "event-dead", operatorLabel: "luca", reason: "Reviewed and approved replay."
  }), /audit storage unavailable/);
  assert.ok(calls.includes("ROLLBACK"));
  assert.equal(calls.some((sql) => sql.includes("UPDATE collaboration_event_outbox")), false);
});

test("outbox finalization rejects malformed lease tokens before querying PostgreSQL", async () => {
  let queryCount = 0;
  const repository = new PostgresOutboxRepository({
    async query() {
      queryCount += 1;
      return { rows: [], rowCount: 0 };
    }
  });
  const malformedTokens = [
    "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
    "aaaaaaaa-aaaa-4aaa-7aaa-aaaaaaaaaaaa",
    "not-a-uuid",
    "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  ];
  for (const leaseToken of malformedTokens) {
    await assert.rejects(repository.acknowledge({
      workerId: "gateway-a", eventId: "event-1", leaseToken
    }), /leaseToken/);
    await assert.rejects(repository.retry({
      workerId: "gateway-a", eventId: "event-1", leaseToken,
      delayMs: 100, error: "temporary"
    }), /leaseToken/);
  }
  assert.equal(queryCount, 0, "invalid fencing tokens must be rejected before database access");
});
