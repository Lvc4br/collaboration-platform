import test from "node:test";
import { EventEmitter } from "node:events";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { InMemoryDocumentRepository, PostgresDocumentRepository } from "../src/document-repository.js";
import { SessionOperationCoordinator } from "../src/session-operation-coordinator.js";
import { InMemorySessionRepository } from "../src/in-memory-session-repository.js";
import { PostgresSessionRepository } from "../src/postgres-session-repository.js";
import { createSession } from "../../sessions/src/index.js";

test("in-memory document journal isolates sessions and deduplicates updates", async () => {
  const repository = new InMemoryDocumentRepository();
  await repository.ensureDocument({ sessionId: "session-a", documentId: "src-main" });
  await repository.ensureDocument({ sessionId: "session-b", documentId: "src-main" });

  const update = new Uint8Array([1, 2, 3]);
  assert.deepEqual(await repository.appendUpdate({
    sessionId: "session-a", documentId: "src-main", updateId: "message-1", update
  }), { stored: true, duplicate: false, sequence: 1 });
  assert.deepEqual(await repository.appendUpdate({
    sessionId: "session-a", documentId: "src-main", updateId: "message-1", update
  }), { stored: false, duplicate: true, sequence: 1 });

  const stored = await repository.getUpdates({ sessionId: "session-a", documentId: "src-main" });
  assert.equal(stored.length, 1);
  assert.deepEqual([...stored[0].update], [1, 2, 3]);
  assert.deepEqual(await repository.getUpdates({ sessionId: "session-b", documentId: "src-main" }), []);
});

test("in-memory document writes recheck the participant role at the persistence boundary", async () => {
  let role = "editor";
  const repository = new InMemoryDocumentRepository({
    operationCoordinator: new SessionOperationCoordinator(),
    authorizeWrite: async ({ sessionId, participantId }) =>
      sessionId === "session-a" && participantId === "participant-a" &&
      ["owner", "editor"].includes(role)
  });
  await repository.ensureDocument({ sessionId: "session-a", documentId: "doc" });

  role = "viewer";
  await assert.rejects(repository.appendUpdate({
    sessionId: "session-a", documentId: "doc", updateId: "denied-write",
    update: new Uint8Array([1]), participantId: "participant-a"
  }), /not authorized/);
  await assert.rejects(repository.storeSnapshot({
    sessionId: "session-a", documentId: "doc", transferId: "transfer-denied",
    update: new Uint8Array([1]), snapshot: new Uint8Array([2]),
    expectedSequence: 0, participantId: "participant-a"
  }), /not authorized/);
  assert.deepEqual(await repository.getUpdates({ sessionId: "session-a", documentId: "doc" }), []);
  assert.equal((await repository.getDocumentSnapshot({ sessionId: "session-a", documentId: "doc" })).sequence, 0);

  role = "editor";
  assert.deepEqual(await repository.appendUpdate({
    sessionId: "session-a", documentId: "doc", updateId: "allowed-write",
    update: new Uint8Array([2]), participantId: "participant-a"
  }), { stored: true, duplicate: false, sequence: 1 });
});


test("in-memory journal rejects reuse of an update ID with different bytes", async () => {
  const repository = new InMemoryDocumentRepository();
  await repository.ensureDocument({ sessionId: "session-a", documentId: "doc" });
  await repository.appendUpdate({
    sessionId: "session-a", documentId: "doc", updateId: "same-id", update: new Uint8Array([1, 2])
  });
  await assert.rejects(repository.appendUpdate({
    sessionId: "session-a", documentId: "doc", updateId: "same-id", update: new Uint8Array([1, 3])
  }), /different payload/);
  const updates = await repository.getUpdates({ sessionId: "session-a", documentId: "doc" });
  assert.equal(updates.length, 1);
  assert.deepEqual([...updates[0].update], [1, 2]);
});

test("in-memory document journal rejects invalid keys and oversized updates", async () => {
  const repository = new InMemoryDocumentRepository();
  await assert.rejects(repository.ensureDocument({ sessionId: "s", documentId: "../secret" }), /safe identifier/);
  await repository.ensureDocument({ sessionId: "s", documentId: "doc" });
  await assert.rejects(repository.appendUpdate({
    sessionId: "s", documentId: "doc", updateId: "u1", update: new Uint8Array(65537)
  }), /between 1 byte and 64 KiB/);
});

test("Postgres document writes lock session authorization before touching the journal", async () => {
  let role = "viewer";
  const calls = [];
  const client = {
    async query(sql, values = []) {
      calls.push({ sql, values });
      if (sql.includes("FROM collaboration_sessions s") && sql.includes("FOR SHARE OF s, p")) {
        return { rows: [{ status: "active", role }] };
      }
      if (sql.includes("SELECT snapshot_sequence")) {
        return { rows: [{ snapshot_sequence: "0", latest_sequence: "0" }] };
      }
      if (sql.includes("SELECT payload_hash, hash_algorithm, sequence")) return { rows: [] };
      if (sql.includes("COUNT(*)")) return { rows: [{ update_count: 0, total_bytes: "0" }] };
      if (sql.includes("RETURNING sequence")) return { rows: [{ sequence: "1" }] };
      if (sql.includes("INSERT INTO collaboration_event_aggregate_sequences")) return { rows: [{ last_sequence: "1" }] };
      return { rows: [], rowCount: 1 };
    },
    release() { calls.push({ sql: "RELEASE" }); }
  };
  const repository = new PostgresDocumentRepository({
    async connect() { return client; }
  });

  await assert.rejects(repository.appendUpdate({
    sessionId: "session-a", documentId: "doc", updateId: "denied-write",
    update: new Uint8Array([1]), participantId: "participant-a"
  }), /not authorized/);
  assert.equal(calls[1].sql.includes("FOR SHARE OF s, p"), true);
  assert.equal(calls.some((call) => call.sql.includes("INSERT INTO collaboration_document_updates")), false);
  assert.equal(calls.at(-2).sql, "ROLLBACK");

  calls.length = 0;
  await assert.rejects(repository.storeSnapshot({
    sessionId: "session-a", documentId: "doc", transferId: "transfer-denied",
    update: new Uint8Array([1]), snapshot: new Uint8Array([2]),
    expectedSequence: 0, participantId: "participant-a"
  }), /not authorized/);
  assert.ok(calls[1].sql.includes("FOR SHARE OF s, p"));
  assert.equal(calls.some((call) => call.sql.includes("UPDATE collaboration_documents SET snapshot_data")), false);
  assert.equal(calls.at(-2).sql, "ROLLBACK");

  calls.length = 0;
  role = "editor";
  assert.deepEqual(await repository.appendUpdate({
    sessionId: "session-a", documentId: "doc", updateId: "allowed-write",
    update: new Uint8Array([2]), participantId: "participant-a"
  }), { stored: true, duplicate: false, sequence: 1 });
  const authorizationIndex = calls.findIndex((call) => call.sql.includes("FOR SHARE OF s, p"));
  const documentLockIndex = calls.findIndex((call) => call.sql.includes("SELECT snapshot_sequence"));
  const journalInsertIndex = calls.findIndex((call) => call.sql.includes("INSERT INTO collaboration_document_updates"));
  assert.ok(authorizationIndex >= 0 && authorizationIndex < documentLockIndex);
  assert.ok(documentLockIndex < journalInsertIndex);
});


test("Postgres journal uses a transaction and stores binary updates idempotently", async () => {
  const calls = [];
  const client = {
    async query(sql, values = []) {
      calls.push({ sql, values });
      if (sql.includes("SELECT snapshot_sequence")) return { rows: [{ document_id: "doc", snapshot_sequence: "0", latest_sequence: "0" }] };
      if (sql.includes("SELECT update_data, sequence FROM collaboration_document_updates")) return { rows: [] };
      if (sql.includes("INSERT INTO collaboration_event_aggregate_sequences")) return { rows: [{ last_sequence: "1" }] };
      if (sql.includes("COUNT(*)")) return { rows: [{ update_count: 0, total_bytes: "0" }] };
      if (sql.includes("RETURNING sequence")) return { rows: [{ sequence: "1" }] };
      return { rows: [], rowCount: 1 };
    },
    release() { calls.push({ sql: "RELEASE" }); }
  };
  const pool = { async connect() { return client; }, async query() { return { rows: [] }; } };
  const repository = new PostgresDocumentRepository(pool);
  const result = await repository.appendUpdate({
    sessionId: "session-a", documentId: "doc", updateId: "message-1", update: new Uint8Array([4, 5])
  });
  assert.deepEqual(result, { stored: true, duplicate: false, sequence: 1 });
  assert.equal(calls[0].sql, "BEGIN");
  assert.ok(calls.some((call) => call.sql.includes("INSERT INTO collaboration_document_updates")));
  const outboxInsert = calls.find((call) => call.sql.includes("INSERT INTO collaboration_event_outbox"));
  assert.ok(outboxInsert, "document update and outbox event must share the transaction");
  assert.match(outboxInsert.values[0], /^document\.updated:[a-f0-9]{64}$/);
  assert.match(outboxInsert.values[1], /^document:[a-f0-9]{64}$/);
  assert.equal(outboxInsert.values[2], 1);
  assert.deepEqual(JSON.parse(outboxInsert.values[3]), {
    sessionId: "session-a", documentId: "doc", updateId: "message-1", sequence: 1, aggregateSequence: 1
  });
  assert.equal(calls.at(-2).sql, "COMMIT");
  assert.equal(calls.at(-1).sql, "RELEASE");
});

test("Postgres duplicate retries return the original receipt after locking the document row", async () => {
  const calls = [];
  const originalUpdate = new Uint8Array([7, 8, 9]);
  const originalHash = createHash("sha256").update(Buffer.from(originalUpdate)).digest("hex");
  const client = {
    async query(sql, values = []) {
      calls.push({ sql, values });
      if (sql.includes("SELECT snapshot_sequence")) {
        return { rows: [{ snapshot_sequence: "0", latest_sequence: "7" }] };
      }
      if (sql.includes("SELECT payload_hash, hash_algorithm, sequence")) {
        return { rows: [{ payload_hash: originalHash, hash_algorithm: "sha256", sequence: "7" }] };
      }
      return { rows: [], rowCount: 1 };
    },
    release() { calls.push({ sql: "RELEASE" }); }
  };
  const repository = new PostgresDocumentRepository({
    async connect() { return client; }
  });

  const result = await repository.appendUpdate({
    sessionId: "session-a",
    documentId: "doc",
    updateId: "participant-operation",
    update: originalUpdate,
    expectedSequence: 0
  });

  assert.deepEqual(result, { stored: false, duplicate: true, sequence: 7 });
  const documentLockIndex = calls.findIndex((call) => call.sql.includes("SELECT snapshot_sequence"));
  const receiptLookupIndex = calls.findIndex((call) => call.sql.includes("SELECT payload_hash, hash_algorithm, sequence"));
  assert.ok(documentLockIndex >= 0 && receiptLookupIndex > documentLockIndex,
    "the document row lock must be acquired before checking the idempotency receipt");
  assert.ok(!calls.some((call) => call.sql.includes("INSERT INTO collaboration_document_updates")));
  assert.ok(!calls.some((call) => call.sql.includes("INSERT INTO collaboration_document_update_receipts")));
  assert.ok(!calls.some((call) => call.sql.includes("INSERT INTO collaboration_event_outbox")));
  assert.ok(!calls.some((call) => call.sql.includes("pg_notify")));
  assert.equal(calls.at(-2).sql, "COMMIT");
});

test("Postgres journal rolls back if a document is not initialized", async () => {
  const calls = [];
  const client = {
    async query(sql) {
      calls.push(sql);
      if (sql.includes("SELECT snapshot_sequence")) return { rows: [] };
      return { rows: [] };
    },
    release() {}
  };
  const repository = new PostgresDocumentRepository({ async connect() { return client; } });
  await assert.rejects(repository.appendUpdate({
    sessionId: "session-a", documentId: "missing", updateId: "u1", update: new Uint8Array([1])
  }), /not been initialized/);
  assert.ok(calls.includes("ROLLBACK"));
});

test("Postgres journal rejects an update ID collision with different bytes", async () => {
  const calls = [];
  const client = {
    async query(sql) {
      calls.push(sql);
      if (sql.includes("SELECT snapshot_sequence")) {
        return { rows: [{ snapshot_sequence: "0", latest_sequence: "1" }] };
      }
      if (sql.includes("SELECT payload_hash, hash_algorithm, sequence")) {
        return { rows: [{ payload_hash: createHash("sha256").update(Buffer.from([1, 2])).digest("hex"), hash_algorithm: "sha256", sequence: "1" }] };
      }
      return { rows: [] };
    },
    release() {}
  };
  const repository = new PostgresDocumentRepository({ async connect() { return client; } });
  await assert.rejects(repository.appendUpdate({
    sessionId: "session-a", documentId: "doc", updateId: "same-id", update: new Uint8Array([1, 3])
  }), /different payload/);
  assert.ok(calls.includes("ROLLBACK"));
  assert.ok(!calls.some((sql) => sql.includes("INSERT INTO collaboration_document_updates")));
});

test("in-memory snapshot compaction removes only updates represented by its sequence", async () => {
  const repository = new InMemoryDocumentRepository();
  await repository.ensureDocument({ sessionId: "session-a", documentId: "doc" });
  const first = await repository.appendUpdate({
    sessionId: "session-a", documentId: "doc", updateId: "u1", update: new Uint8Array([1])
  });
  const second = await repository.appendUpdate({
    sessionId: "session-a", documentId: "doc", updateId: "u2", update: new Uint8Array([2])
  });
  const snapshot = new Uint8Array([8, 8]);
  assert.deepEqual(await repository.compactDocument({
    sessionId: "session-a", documentId: "doc", snapshot, throughSequence: first.sequence
  }), { compacted: true, removedUpdates: 1, sequence: first.sequence });

  const storedSnapshot = await repository.getDocumentSnapshot({ sessionId: "session-a", documentId: "doc" });
  assert.deepEqual([...storedSnapshot.snapshot], [8, 8]);
  assert.equal(storedSnapshot.sequence, first.sequence);
  const remaining = await repository.getUpdates({ sessionId: "session-a", documentId: "doc" });
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].sequence, second.sequence);
  assert.deepEqual([...remaining[0].update], [2]);
  await assert.rejects(repository.compactDocument({
    sessionId: "session-a", documentId: "doc", snapshot, throughSequence: 0
  }), /outside the document journal range/);
});

test("in-memory snapshots and returned update bytes are defensive copies", async () => {
  const repository = new InMemoryDocumentRepository();
  await repository.ensureDocument({ sessionId: "s", documentId: "doc" });
  const snapshot = new Uint8Array([4, 5]);
  await repository.compactDocument({ sessionId: "s", documentId: "doc", snapshot, throughSequence: 0 });
  snapshot[0] = 99;
  const loaded = await repository.getDocumentSnapshot({ sessionId: "s", documentId: "doc" });
  assert.deepEqual([...loaded.snapshot], [4, 5]);
});

test("in-memory journal rejects stale writers and preserves later updates during compaction", async () => {
  const repository = new InMemoryDocumentRepository();
  await repository.ensureDocument({ sessionId: "session-a", documentId: "doc" });
  const first = await repository.appendUpdate({
    sessionId: "session-a", documentId: "doc", updateId: "first", update: new Uint8Array([1]),
    expectedSequence: 0
  });
  assert.equal(first.sequence, 1);
  await assert.rejects(repository.appendUpdate({
    sessionId: "session-a", documentId: "doc", updateId: "stale", update: new Uint8Array([2]),
    expectedSequence: 0
  }), /replica is stale/);

  const second = await repository.appendUpdate({
    sessionId: "session-a", documentId: "doc", updateId: "second", update: new Uint8Array([3]),
    expectedSequence: 1
  });
  assert.equal(second.sequence, 2);
  const compacted = await repository.compactDocument({
    sessionId: "session-a", documentId: "doc", snapshot: new Uint8Array([9]), throughSequence: first.sequence
  });
  assert.equal(compacted.removedUpdates, 1);
  const remaining = await repository.getUpdates({ sessionId: "session-a", documentId: "doc" });
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].sequence, second.sequence);
  assert.deepEqual(await repository.appendUpdate({
    sessionId: "session-a", documentId: "doc", updateId: "first", update: new Uint8Array([1]),
    expectedSequence: 2
  }), { stored: false, duplicate: true, sequence: first.sequence });
  await assert.rejects(repository.appendUpdate({
    sessionId: "session-a", documentId: "doc", updateId: "first", update: new Uint8Array([9]),
    expectedSequence: 2
  }), /different payload/);
});


test("in-memory transferred snapshots are atomic, stale-safe, and idempotent", async () => {
  const repository = new InMemoryDocumentRepository();
  await repository.ensureDocument({ sessionId: "session-a", documentId: "large-doc" });
  const initial = await repository.appendUpdate({ sessionId: "session-a", documentId: "large-doc", updateId: "before-transfer", update: new Uint8Array([1, 2]), expectedSequence: 0 });
  const snapshot = new Uint8Array([9, 8, 7]);
  const transferId = "123e4567-e89b-42d3-a456-426614174000";
  const committed = initial.sequence + 1;
  assert.deepEqual(await repository.storeSnapshot({ sessionId: "session-a", documentId: "large-doc", transferId, update: new Uint8Array([4, 5]), snapshot, expectedSequence: initial.sequence }), { stored: true, duplicate: false, sequence: committed });
  assert.deepEqual(await repository.getUpdates({ sessionId: "session-a", documentId: "large-doc" }), []);
  assert.deepEqual([...(await repository.getDocumentSnapshot({ sessionId: "session-a", documentId: "large-doc" })).snapshot], [9, 8, 7]);
  assert.deepEqual(await repository.storeSnapshot({ sessionId: "session-a", documentId: "large-doc", transferId, update: new Uint8Array([4, 5]), snapshot, expectedSequence: initial.sequence }), { stored: false, duplicate: true, sequence: committed });
  await assert.rejects(repository.storeSnapshot({ sessionId: "session-a", documentId: "large-doc", transferId: "123e4567-e89b-42d3-a456-426614174001", update: new Uint8Array([6]), snapshot: new Uint8Array([1]), expectedSequence: initial.sequence }), /replica is stale/);
  const afterSnapshot = await repository.appendUpdate({
    sessionId: "session-a", documentId: "large-doc", updateId: "after-snapshot",
    update: new Uint8Array([7]), expectedSequence: committed
  });
  assert.equal(afterSnapshot.sequence, committed + 1);
  await assert.rejects(repository.storeSnapshot({
    sessionId: "session-a", documentId: "large-doc",
    transferId: "123e4567-e89b-42d3-a456-426614174002",
    update: new Uint8Array([8]), snapshot: new Uint8Array([2]), expectedSequence: committed
  }), /replica is stale/);
  await assert.rejects(repository.storeSnapshot({ sessionId: "session-a", documentId: "large-doc", transferId, update: new Uint8Array([4, 6]), snapshot: new Uint8Array([1]), expectedSequence: initial.sequence }), /different payload/);
});


test("Postgres document event subscription validates notifications and releases its listener", async () => {
  const calls = [];
  const client = new EventEmitter();
  client.query = async (sql) => { calls.push(sql); return { rows: [] }; };
  client.release = () => calls.push("RELEASE");
  const repository = new PostgresDocumentRepository({
    async connect() { return client; }
  });
  const events = [];
  const unsubscribe = await repository.subscribe((event) => events.push(event));
  assert.ok(calls.includes("LISTEN collaboration_document_events"));

  client.emit("notification", {
    channel: "collaboration_document_events",
    payload: JSON.stringify({ sessionId: "session-a", documentId: "src-main", sequence: 7 })
  });
  client.emit("notification", {
    channel: "unrelated_channel",
    payload: JSON.stringify({ sessionId: "session-a", documentId: "src-main", sequence: 8 })
  });
  client.emit("notification", {
    channel: "collaboration_document_events",
    payload: "not-json"
  });
  assert.deepEqual(events, [{ sessionId: "session-a", documentId: "src-main", sequence: 7 }]);

  await unsubscribe();
  assert.ok(calls.includes("UNLISTEN collaboration_document_events"));
  assert.equal(calls.at(-1), "RELEASE");
  await unsubscribe();
  assert.equal(calls.filter((item) => item === "RELEASE").length, 1);
});

test("Postgres document event subscription releases its connection when LISTEN fails", async () => {
  let released = false;
  const client = new EventEmitter();
  client.query = async () => { throw new Error("listener unavailable"); };
  client.release = () => { released = true; };
  const repository = new PostgresDocumentRepository({
    async connect() { return client; }
  });
  await assert.rejects(repository.subscribe(() => {}), /listener unavailable/);
  assert.equal(released, true);
  assert.equal(client.listenerCount("notification"), 0);
});


test("in-memory getDocumentState returns a consistent snapshot and ordered journal", async () => {
  const repository = new InMemoryDocumentRepository();
  await repository.ensureDocument({ sessionId: "session-a", documentId: "doc" });
  await repository.appendUpdate({ sessionId: "session-a", documentId: "doc", updateId: "u1", update: new Uint8Array([1]) });
  await repository.compactDocument({ sessionId: "session-a", documentId: "doc", snapshot: new Uint8Array([9]), throughSequence: 1 });
  await repository.appendUpdate({ sessionId: "session-a", documentId: "doc", updateId: "u2", update: new Uint8Array([2]) });
  const state = await repository.getDocumentState({ sessionId: "session-a", documentId: "doc" });
  assert.deepEqual([...state.snapshot], [9]);
  assert.equal(state.sequence, 1);
  assert.deepEqual(state.updates.map((item) => item.sequence), [2]);
  assert.deepEqual([...state.updates[0].update], [2]);
});

test("Postgres document append rolls back journal and receipt when outbox persistence fails", async () => {
  const calls = [];
  const client = {
    async query(sql, values = []) {
      calls.push({ sql, values });
      if (sql.includes("SELECT snapshot_sequence")) {
        return { rows: [{ snapshot_sequence: "0", latest_sequence: "0" }] };
      }
      if (sql.includes("SELECT payload_hash, hash_algorithm, sequence")) return { rows: [] };
      if (sql.includes("SELECT COUNT(*)::int AS update_count")) {
        return { rows: [{ update_count: 0, total_bytes: "0" }] };
      }
      if (sql.includes("INSERT INTO collaboration_document_updates")) {
        return { rows: [{ sequence: "1" }] };
      }
      if (sql.includes("INSERT INTO collaboration_event_aggregate_sequences")) {
        return { rows: [{ last_sequence: "1" }] };
      }
      if (sql.includes("INSERT INTO collaboration_event_outbox")) {
        throw new Error("outbox storage unavailable");
      }
      return { rows: [], rowCount: 1 };
    },
    release() { calls.push({ sql: "RELEASE" }); }
  };
  const repository = new PostgresDocumentRepository({ async connect() { return client; } });
  await assert.rejects(repository.appendUpdate({
    sessionId: "session-a",
    documentId: "doc",
    updateId: "update-atomic",
    update: new Uint8Array([1, 2, 3]),
    expectedSequence: 0
  }), /outbox storage unavailable/);

  const journalInsert = calls.findIndex((call) => call.sql.includes("INSERT INTO collaboration_document_updates"));
  const receiptInsert = calls.findIndex((call) => call.sql.includes("INSERT INTO collaboration_document_update_receipts"));
  const outboxInsert = calls.findIndex((call) => call.sql.includes("INSERT INTO collaboration_event_outbox"));
  const rollback = calls.findIndex((call) => call.sql === "ROLLBACK");
  assert.ok(journalInsert >= 0 && receiptInsert > journalInsert && outboxInsert > receiptInsert);
  assert.ok(rollback > outboxInsert, "the entire write transaction must roll back after outbox failure");
  assert.equal(calls.some((call) => call.sql === "COMMIT"), false);
  assert.equal(calls.at(-1).sql, "RELEASE");
});


test("Postgres compaction writes an outbox event in the same transaction", async () => {
  const calls = [];
  const client = {
    async query(sql, values = []) {
      calls.push({ sql, values });
      if (sql.includes("SELECT snapshot_sequence")) {
        return { rows: [{ snapshot_sequence: "0", latest_sequence: "1" }] };
      }
      if (sql.includes("SELECT MAX(sequence)")) return { rows: [{ sequence: "1" }] };
      if (sql.includes("INSERT INTO collaboration_event_aggregate_sequences")) return { rows: [{ last_sequence: "2" }] };
      if (sql.includes("DELETE FROM collaboration_document_updates")) return { rows: [], rowCount: 1 };
      return { rows: [], rowCount: 1 };
    },
    release() { calls.push({ sql: "RELEASE" }); }
  };
  const repository = new PostgresDocumentRepository({ async connect() { return client; } });
  assert.deepEqual(await repository.compactDocument({
    sessionId: "session-a", documentId: "doc", snapshot: new Uint8Array([9]), throughSequence: 1
  }), { compacted: true, removedUpdates: 1, sequence: 1 });
  const event = calls.find((call) => call.sql.includes("INSERT INTO collaboration_event_outbox"));
  assert.ok(event);
  assert.equal(event.values[1], "document:" + createHash("sha256").update(JSON.stringify(["session-a", "doc"])).digest("hex"));
  assert.equal(event.values[2], 2);
  assert.deepEqual(JSON.parse(event.values[3]), { sessionId: "session-a", documentId: "doc", sequence: 1, aggregateSequence: 2 });
  assert.equal(calls.at(-2).sql, "COMMIT");
});

test("Postgres transferred snapshots advance the durable revision and reject a competing stale snapshot", async () => {
  let sequence = 0;
  const receipts = new Map();
  const client = {
    async query(sql, values = []) {
      if (sql.includes("SELECT GREATEST(snapshot_sequence")) {
        return { rows: [{ latest_sequence: String(sequence) }] };
      }
      if (sql.includes("nextval(pg_get_serial_sequence")) {
        sequence += 1;
        return { rows: [{ sequence: String(sequence) }] };
      }
      if (sql.includes("SELECT payload_hash, hash_algorithm, sequence")) {
        const receipt = receipts.get(values[2]);
        return { rows: receipt ? [receipt] : [] };
      }
      if (sql.includes("UPDATE collaboration_documents SET snapshot_data")) {
        sequence = Number(values[3]);
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("INSERT INTO collaboration_document_update_receipts")) {
        receipts.set(values[2], { payload_hash: values[3], hash_algorithm: "sha256", sequence: String(values[4]) });
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("INSERT INTO collaboration_event_aggregate_sequences")) return { rows: [{ last_sequence: String(sequence) }] };
      return { rows: [], rowCount: 1 };
    },
    release() {}
  };
  const repository = new PostgresDocumentRepository({ async connect() { return client; } });
  const first = await repository.storeSnapshot({
    sessionId: "session-a", documentId: "doc",
    transferId: "123e4567-e89b-42d3-a456-426614174000",
    update: new Uint8Array([1]), snapshot: new Uint8Array([9]), expectedSequence: 0
  });
  assert.equal(first.sequence, 1);
  await assert.rejects(repository.storeSnapshot({
    sessionId: "session-a", documentId: "doc",
    transferId: "123e4567-e89b-42d3-a456-426614174001",
    update: new Uint8Array([2]), snapshot: new Uint8Array([8]), expectedSequence: 0
  }), /replica is stale/);
  assert.equal(sequence, 1, "the competing stale snapshot must not overwrite the committed snapshot");
});


test("Postgres transferred snapshots accept global sequence gaps without assuming per-document contiguity", async () => {
  const calls = [];
  const client = {
    async query(sql, values = []) {
      calls.push({ sql, values });
      if (sql.includes("SELECT GREATEST(snapshot_sequence")) return { rows: [{ latest_sequence: "0" }] };
      if (sql.includes("nextval(pg_get_serial_sequence")) return { rows: [{ sequence: "41" }] };
      if (sql.includes("SELECT payload_hash, hash_algorithm, sequence")) return { rows: [] };
      if (sql.includes("INSERT INTO collaboration_event_aggregate_sequences")) return { rows: [{ last_sequence: "1" }] };
      return { rows: [], rowCount: 1 };
    },
    release() {}
  };
  const repository = new PostgresDocumentRepository({ async connect() { return client; } });
  const result = await repository.storeSnapshot({
    sessionId: "session-a", documentId: "new-doc",
    transferId: "123e4567-e89b-42d3-a456-426614174042",
    update: new Uint8Array([4]), snapshot: new Uint8Array([9]), expectedSequence: 0
  });
  assert.deepEqual(result, { stored: true, duplicate: false, sequence: 41 });
  const update = calls.find((call) => call.sql.includes("UPDATE collaboration_documents SET snapshot_data"));
  assert.equal(update.values[3], 41);
  const notification = calls.find((call) => call.sql.includes("pg_notify('collaboration_document_events'"));
  assert.deepEqual(JSON.parse(notification.values[0]), {
    sessionId: "session-a", documentId: "new-doc", sequence: 41
  });
});

test("Postgres transferred snapshot writes an outbox event atomically", async () => {
  const calls = [];
  const client = {
    async query(sql, values = []) {
      calls.push({ sql, values });
      if (sql.includes("SELECT GREATEST(snapshot_sequence")) return { rows: [{ latest_sequence: "0" }] };
      if (sql.includes("nextval(pg_get_serial_sequence")) return { rows: [{ sequence: "1" }] };
      if (sql.includes("SELECT payload_hash, hash_algorithm, sequence")) return { rows: [] };
      if (sql.includes("INSERT INTO collaboration_event_aggregate_sequences")) return { rows: [{ last_sequence: "1" }] };
      return { rows: [], rowCount: 1 };
    },
    release() { calls.push({ sql: "RELEASE" }); }
  };
  const repository = new PostgresDocumentRepository({ async connect() { return client; } });
  const result = await repository.storeSnapshot({
    sessionId: "session-a", documentId: "doc",
    transferId: "123e4567-e89b-42d3-a456-426614174000",
    update: new Uint8Array([1]), snapshot: new Uint8Array([9]), expectedSequence: 0
  });
  assert.deepEqual(result, { stored: true, duplicate: false, sequence: 1 });
  const event = calls.find((call) => call.sql.includes("INSERT INTO collaboration_event_outbox"));
  assert.ok(event);
  assert.equal(event.values[1], "document:" + createHash("sha256").update(JSON.stringify(["session-a", "doc"])).digest("hex"));
  assert.equal(event.values[2], 1);
  assert.deepEqual(JSON.parse(event.values[3]), { sessionId: "session-a", documentId: "doc", sequence: 1, aggregateSequence: 1 });
  assert.equal(calls.at(-2).sql, "COMMIT");
});

test("Postgres getDocumentState reads snapshot and journal in one repeatable-read transaction", async () => {
  const calls = [];
  const client = {
    async query(sql) {
      calls.push(sql);
      if (sql.includes("SELECT snapshot_data")) {
        return { rows: [{ snapshot_data: Buffer.from([9]), snapshot_sequence: "4" }] };
      }
      if (sql.includes("SELECT update_id, update_data, sequence")) {
        return { rows: [{ update_id: "u5", update_data: Buffer.from([5]), sequence: "5" }] };
      }
      return { rows: [] };
    },
    release() { calls.push("RELEASE"); }
  };
  const repository = new PostgresDocumentRepository({ async connect() { return client; } });
  const state = await repository.getDocumentState({ sessionId: "session-a", documentId: "doc" });
  assert.deepEqual([...state.snapshot], [9]);
  assert.equal(state.sequence, 4);
  assert.deepEqual(state.updates.map((item) => item.sequence), [5]);
  assert.equal(calls[0], "BEGIN");
  assert.ok(calls.includes("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY"));
  assert.equal(calls.at(-2), "COMMIT");
  assert.equal(calls.at(-1), "RELEASE");
});


test("Postgres document event subscription reconnects after listener connection loss", async () => {
  const clients = [];
  const calls = [];
  const repository = new PostgresDocumentRepository({
    async connect() {
      const client = new EventEmitter();
      client.query = async (sql) => { calls.push(sql); return { rows: [] }; };
      client.release = (error) => calls.push(error ? "RELEASE_ERROR" : "RELEASE");
      clients.push(client);
      return client;
    }
  });
  const disconnected = [];
  let reconnected = 0;
  const unsubscribe = await repository.subscribe(() => {}, {
    reconnectDelayMs: 5,
    maxReconnectDelayMs: 10,
    onDisconnect: (error) => disconnected.push(error.message),
    onReconnect: () => { reconnected += 1; }
  });
  assert.equal(clients.length, 1);
  clients[0].emit("error", new Error("database connection lost"));

  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(disconnected.length, 1);
  assert.equal(disconnected[0], "database connection lost");
  assert.equal(reconnected, 1);
  assert.equal(clients.length, 2);
  assert.ok(calls.filter((sql) => sql === "LISTEN collaboration_document_events").length >= 2);

  await unsubscribe();
  assert.ok(calls.includes("UNLISTEN collaboration_document_events"));
  assert.equal(calls.filter((item) => item === "RELEASE").length, 1);
});

test("Postgres document event subscription stops reconnecting after unsubscribe", async () => {
  let connects = 0;
  const client = new EventEmitter();
  client.query = async () => ({ rows: [] });
  client.release = () => {};
  const repository = new PostgresDocumentRepository({
    async connect() { connects += 1; return client; }
  });
  const unsubscribe = await repository.subscribe(() => {}, {
    reconnectDelayMs: 10,
    maxReconnectDelayMs: 10
  });
  client.emit("error", new Error("database connection lost"));
  await unsubscribe();
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(connects, 1);
});

test("Postgres journal can disable outbox inserts for LISTEN/NOTIFY-only deployments", async () => {
  const calls = [];
  const client = {
    async query(sql, values = []) {
      calls.push({ sql, values });
      if (sql.includes("SELECT snapshot_sequence")) {
        return { rows: [{ document_id: "doc", snapshot_sequence: "0", latest_sequence: "0" }] };
      }
      if (sql.includes("SELECT update_data, sequence FROM collaboration_document_updates")) {
        return { rows: [] };
      }
      if (sql.includes("COUNT(*)")) return { rows: [{ update_count: 0, total_bytes: "0" }] };
      if (sql.includes("RETURNING sequence")) return { rows: [{ sequence: "1" }] };
      return { rows: [], rowCount: 1 };
    },
    release() {}
  };
  const repository = new PostgresDocumentRepository({
    async connect() { return client; }
  }, { outboxEnabled: false });
  await repository.appendUpdate({
    sessionId: "session-a", documentId: "doc", updateId: "message-1", update: new Uint8Array([1])
  });
  assert.ok(calls.some((call) => call.sql.includes("INSERT INTO collaboration_document_updates")));
  assert.ok(calls.some((call) => call.sql.includes("pg_notify('collaboration_document_events'")));
  assert.equal(calls.some((call) => call.sql.includes("INSERT INTO collaboration_event_outbox")), false);
});


async function createAuthorizedMemoryRepositories({ beforeAuthorization = async () => {} } = {}) {
  const coordinator = new SessionOperationCoordinator();
  const sessions = new InMemorySessionRepository({ operationCoordinator: coordinator });
  const session = createSession({
    id: "session-race", ownerId: "owner-a", ownerDisplayName: "Owner"
  });
  await sessions.createSession({
    session, accessTokenHash: "owner-access", refreshTokenHash: "owner-refresh",
    inviteTokenHash: "invite-token", inviteExpiresAt: new Date(Date.now() + 60_000).toISOString()
  });
  await sessions.joinSession({
    sessionId: "session-race", inviteTokenHash: "invite-token",
    participant: { id: "participant-a", displayName: "Editor" },
    accessTokenHash: "participant-access", refreshTokenHash: "participant-refresh"
  });
  await sessions.changeParticipantRole({
    sessionId: "session-race", actorId: "owner-a", targetId: "participant-a", role: "editor"
  });
  const documents = new InMemoryDocumentRepository({
    operationCoordinator: coordinator,
    authorizeWrite: async ({ sessionId, participantId }) => {
      await beforeAuthorization();
      const current = await sessions.getSession(sessionId);
      return current?.status === "active" &&
        current.participants.some((participant) =>
          participant.id === participantId && ["owner", "editor"].includes(participant.role)
        );
    }
  });
  await documents.ensureDocument({ sessionId: "session-race", documentId: "doc" });
  return { coordinator, sessions, documents };
}

test("shared session coordinator orders in-memory writes before role revocation", async () => {
  let releaseAuthorization;
  let authorizationStarted;
  const started = new Promise((resolve) => { authorizationStarted = resolve; });
  const blocked = new Promise((resolve) => { releaseAuthorization = resolve; });
  const { sessions, documents } = await createAuthorizedMemoryRepositories({
    beforeAuthorization: async () => {
      authorizationStarted();
      await blocked;
    }
  });

  const write = documents.appendUpdate({
    sessionId: "session-race", documentId: "doc", updateId: "before-revoke",
    update: new Uint8Array([1]), participantId: "participant-a"
  });
  await started;

  let revocationFinished = false;
  const revocation = sessions.changeParticipantRole({
    sessionId: "session-race", actorId: "owner-a", targetId: "participant-a", role: "viewer"
  }).then((result) => { revocationFinished = true; return result; });
  await Promise.resolve();
  assert.equal(revocationFinished, false, "role revocation must wait for the authorized write");

  releaseAuthorization();
  assert.deepEqual(await write, { stored: true, duplicate: false, sequence: 1 });
  await revocation;
  assert.equal(revocationFinished, true);
  await assert.rejects(documents.appendUpdate({
    sessionId: "session-race", documentId: "doc", updateId: "after-revoke",
    update: new Uint8Array([2]), participantId: "participant-a"
  }), /not authorized/);
});

test("snapshot writes serialize with owner session closure", async () => {
  let releaseAuthorization;
  let authorizationStarted;
  const started = new Promise((resolve) => { authorizationStarted = resolve; });
  const blocked = new Promise((resolve) => { releaseAuthorization = resolve; });
  const { sessions, documents } = await createAuthorizedMemoryRepositories({
    beforeAuthorization: async () => {
      authorizationStarted();
      await blocked;
    }
  });

  const snapshot = documents.storeSnapshot({
    sessionId: "session-race", documentId: "doc", transferId: "snapshot-before-close",
    update: new Uint8Array([1]), snapshot: new Uint8Array([2]),
    expectedSequence: 0, participantId: "participant-a"
  });
  await started;

  let closureFinished = false;
  const closure = sessions.leaveSession({
    sessionId: "session-race", participantId: "owner-a", accessTokenHash: "owner-access"
  }).then((status) => { closureFinished = true; return status; });
  await Promise.resolve();
  assert.equal(closureFinished, false, "session closure must wait for the in-flight snapshot");

  releaseAuthorization();
  assert.deepEqual(await snapshot, { stored: true, duplicate: false, sequence: 1 });
  assert.equal(await closure, "closed");
  assert.equal(closureFinished, true);
  await assert.rejects(documents.storeSnapshot({
    sessionId: "session-race", documentId: "doc", transferId: "snapshot-after-close",
    update: new Uint8Array([3]), snapshot: new Uint8Array([4]),
    expectedSequence: 1, participantId: "participant-a"
  }), /not authorized/);
});


test("in-memory compaction waits for a queued authorized document append", async () => {
  let releaseAuthorization;
  let authorizationStarted;
  const started = new Promise((resolve) => { authorizationStarted = resolve; });
  const blocked = new Promise((resolve) => { releaseAuthorization = resolve; });
  const { documents } = await createAuthorizedMemoryRepositories({
    beforeAuthorization: async () => {
      authorizationStarted();
      await blocked;
    }
  });

  const append = documents.appendUpdate({
    sessionId: "session-race", documentId: "doc", updateId: "before-compaction",
    update: new Uint8Array([1]), participantId: "participant-a"
  });
  await started;

  let compactionFinished = false;
  const compaction = documents.compactDocument({
    sessionId: "session-race", documentId: "doc",
    snapshot: new Uint8Array([9]), throughSequence: 1
  }).then((result) => { compactionFinished = true; return result; });
  await Promise.resolve();
  assert.equal(compactionFinished, false, "compaction must wait for the pending append");

  releaseAuthorization();
  assert.deepEqual(await append, { stored: true, duplicate: false, sequence: 1 });
  assert.deepEqual(await compaction, { compacted: true, removedUpdates: 1, sequence: 1 });
  assert.equal(compactionFinished, true);
  const state = await documents.getDocumentState({ sessionId: "session-race", documentId: "doc" });
  assert.deepEqual(state.updates, []);
  assert.deepEqual([...state.snapshot], [9]);
});

test("in-memory document deletion waits for a queued authorized append", async () => {
  let releaseAuthorization;
  let authorizationStarted;
  const started = new Promise((resolve) => { authorizationStarted = resolve; });
  const blocked = new Promise((resolve) => { releaseAuthorization = resolve; });
  const { documents } = await createAuthorizedMemoryRepositories({
    beforeAuthorization: async () => {
      authorizationStarted();
      await blocked;
    }
  });

  const append = documents.appendUpdate({
    sessionId: "session-race", documentId: "doc", updateId: "before-delete",
    update: new Uint8Array([1]), participantId: "participant-a"
  });
  await started;

  let deletionFinished = false;
  const deletion = documents.deleteDocument({
    sessionId: "session-race", documentId: "doc"
  }).then((result) => { deletionFinished = true; return result; });
  await Promise.resolve();
  assert.equal(deletionFinished, false, "deletion must wait for the pending append");

  releaseAuthorization();
  assert.deepEqual(await append, { stored: true, duplicate: false, sequence: 1 });
  assert.equal(await deletion, true);
  assert.equal(deletionFinished, true);
  assert.equal(await documents.getDocumentState({ sessionId: "session-race", documentId: "doc" }), null);
});

test("participant joins wait for in-flight authorized document writes", async () => {
  let releaseAuthorization;
  let authorizationStarted;
  const started = new Promise((resolve) => { authorizationStarted = resolve; });
  const blocked = new Promise((resolve) => { releaseAuthorization = resolve; });
  const { sessions, documents } = await createAuthorizedMemoryRepositories({
    beforeAuthorization: async () => {
      authorizationStarted();
      await blocked;
    }
  });

  const append = documents.appendUpdate({
    sessionId: "session-race", documentId: "doc", updateId: "before-join",
    update: new Uint8Array([1]), participantId: "participant-a"
  });
  await started;

  let joinFinished = false;
  const joining = sessions.joinSession({
    sessionId: "session-race", inviteTokenHash: "invite-token",
    participant: { id: "participant-b", displayName: "Second participant", joinedAt: new Date().toISOString() },
    accessTokenHash: "participant-b-access", refreshTokenHash: "participant-b-refresh"
  }).then((result) => { joinFinished = true; return result; });
  await Promise.resolve();
  assert.equal(joinFinished, false, "join must wait for the pending document write");

  releaseAuthorization();
  await append;
  const joined = await joining;
  assert.equal(joinFinished, true);
  assert.ok(joined.session.participants.some((participant) => participant.id === "participant-b"));
});


test("in-memory repositories fail closed when authorization is enabled without participant identity", async () => {
  const operationCoordinator = new SessionOperationCoordinator();
  const repository = new InMemoryDocumentRepository({
    operationCoordinator,
    authorizeWrite: async () => true
  });
  await repository.ensureDocument({ sessionId: "session-a", documentId: "doc" });

  await assert.rejects(repository.appendUpdate({
    sessionId: "session-a", documentId: "doc", updateId: "missing-identity",
    update: new Uint8Array([1])
  }), /participantId is required/);
  await assert.rejects(repository.storeSnapshot({
    sessionId: "session-a", documentId: "doc", transferId: "missing-identity-snapshot",
    update: new Uint8Array([1]), snapshot: new Uint8Array([2]), expectedSequence: 0
  }), /participantId is required/);
  assert.deepEqual(await repository.getUpdates({ sessionId: "session-a", documentId: "doc" }), []);
});


test("invitation revocation waits for an in-flight authorized write", async () => {
  let releaseAuthorization;
  let authorizationStarted;
  const started = new Promise((resolve) => { authorizationStarted = resolve; });
  const blocked = new Promise((resolve) => { releaseAuthorization = resolve; });
  const { sessions, documents } = await createAuthorizedMemoryRepositories({
    beforeAuthorization: async () => {
      authorizationStarted();
      await blocked;
    }
  });

  const append = documents.appendUpdate({
    sessionId: "session-race", documentId: "doc", updateId: "before-invite-revoke",
    update: new Uint8Array([1]), participantId: "participant-a"
  });
  await started;

  let revokeFinished = false;
  const revocation = sessions.revokeInvitation({
    sessionId: "session-race", actorId: "owner-a"
  }).then((result) => { revokeFinished = true; return result; });
  await Promise.resolve();
  assert.equal(revokeFinished, false, "invitation revocation must use the shared session queue");

  releaseAuthorization();
  await append;
  assert.equal(await revocation, true);
  assert.equal(revokeFinished, true);
  const join = await sessions.joinSession({
    sessionId: "session-race", inviteTokenHash: "invite-token",
    participant: { id: "participant-b", displayName: "Late joiner", joinedAt: new Date().toISOString() },
    accessTokenHash: "participant-b-access", refreshTokenHash: "participant-b-refresh"
  });
  assert.equal(join, null);
});

test("refresh rotation cannot recreate credentials after a queued participant departure", async () => {
  let releaseAuthorization;
  let authorizationStarted;
  const started = new Promise((resolve) => { authorizationStarted = resolve; });
  const blocked = new Promise((resolve) => { releaseAuthorization = resolve; });
  const { sessions, documents } = await createAuthorizedMemoryRepositories({
    beforeAuthorization: async () => {
      authorizationStarted();
      await blocked;
    }
  });

  const append = documents.appendUpdate({
    sessionId: "session-race", documentId: "doc", updateId: "before-leave",
    update: new Uint8Array([1]), participantId: "participant-a"
  });
  await started;

  const departure = sessions.leaveSession({
    sessionId: "session-race", participantId: "participant-a",
    accessTokenHash: "participant-access"
  });
  const rotation = sessions.rotateRefreshToken({
    refreshTokenHash: "participant-refresh", operationId: "rotate-after-leave",
    accessTokenHash: "participant-new-access", nextRefreshTokenHash: "participant-new-refresh"
  });
  releaseAuthorization();
  await append;
  assert.equal(await departure, "active");
  assert.deepEqual(await rotation, { status: "invalid" });
  assert.equal(await sessions.getAccessIdentity("participant-new-access"), null);
});


test("in-memory document reads wait for previously queued writes", async () => {
  let releaseAuthorization;
  let authorizationStarted;
  const started = new Promise((resolve) => { authorizationStarted = resolve; });
  const blocked = new Promise((resolve) => { releaseAuthorization = resolve; });
  const { documents } = await createAuthorizedMemoryRepositories({
    beforeAuthorization: async () => {
      authorizationStarted();
      await blocked;
    }
  });

  const append = documents.appendUpdate({
    sessionId: "session-race", documentId: "doc", updateId: "before-read",
    update: new Uint8Array([7]), participantId: "participant-a"
  });
  await started;

  let readFinished = false;
  const read = documents.getDocumentState({
    sessionId: "session-race", documentId: "doc"
  }).then((state) => { readFinished = true; return state; });
  await Promise.resolve();
  assert.equal(readFinished, false, "read must not overtake the queued write");

  releaseAuthorization();
  await append;
  const state = await read;
  assert.equal(readFinished, true);
  assert.equal(state.updates.length, 1);
  assert.deepEqual([...state.updates[0].update], [7]);
});

test("in-memory authorized repository requires an explicitly shared coordinator", () => {
  assert.throws(() => new InMemoryDocumentRepository({
    authorizeWrite: async () => true
  }), /operationCoordinator is required/);
});

test("Postgres document repository discards a client when rollback fails", async () => {
  const originalError = new Error("authorization query failed");
  const rollbackError = new Error("connection lost during rollback");
  let releasedWith;
  const client = {
    async query(sql) {
      if (sql === "BEGIN") return { rows: [] };
      if (sql.includes("FOR SHARE OF s, p")) throw originalError;
      if (sql === "ROLLBACK") throw rollbackError;
      throw new Error("Unexpected query: " + sql);
    },
    release(error) { releasedWith = error; }
  };
  const repository = new PostgresDocumentRepository({
    async connect() { return client; }
  });

  await assert.rejects(repository.appendUpdate({
    sessionId: "session-a",
    documentId: "doc",
    updateId: "update-1",
    update: new Uint8Array([1]),
    participantId: "participant-a"
  }), (error) => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.cause, originalError);
    assert.deepEqual(error.errors, [originalError, rollbackError]);
    return true;
  });
  assert.equal(releasedWith, rollbackError);
});

test("Postgres session repository discards a client when rollback fails", async () => {
  const originalError = new Error("insert failed");
  const rollbackError = new Error("connection lost during rollback");
  let releasedWith;
  const client = {
    async query(sql) {
      if (sql === "BEGIN") return { rows: [] };
      if (sql === "ROLLBACK") throw rollbackError;
      throw originalError;
    },
    release(error) { releasedWith = error; }
  };
  const repository = new PostgresSessionRepository({
    async connect() { return client; }
  });
  const session = createSession({
    id: "session-a",
    ownerId: "owner-a",
    ownerDisplayName: "Owner"
  });

  await assert.rejects(repository.createSession({
    session,
    accessTokenHash: "a".repeat(64),
    refreshTokenHash: "b".repeat(64),
    familyId: "family-a",
    inviteTokenHash: "c".repeat(64),
    inviteExpiresAt: new Date(Date.now() + 60_000).toISOString()
  }), (error) => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.cause, originalError);
    assert.deepEqual(error.errors, [originalError, rollbackError]);
    return true;
  });
  assert.equal(releasedWith, rollbackError);
});

test("Postgres snapshot transfer replay after a lost ACK returns its original revision without rewriting state", async () => {
  const calls = [];
  let latestSequence = 0;
  let receipt = null;
  let snapshotWrites = 0;
  let outboxWrites = 0;
  const client = {
    async query(sql, values = []) {
      calls.push({ sql, values });
      if (sql.includes("SELECT GREATEST(snapshot_sequence")) {
        return { rows: [{ latest_sequence: String(latestSequence) }] };
      }
      if (sql.includes("SELECT payload_hash, hash_algorithm, sequence")) {
        return { rows: receipt ? [receipt] : [] };
      }
      if (sql.includes("SELECT nextval(pg_get_serial_sequence")) {
        return { rows: [{ sequence: String(latestSequence + 1) }] };
      }
      if (sql.includes("UPDATE collaboration_documents SET snapshot_data")) {
        snapshotWrites += 1;
        latestSequence = Number(values[3]);
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("INSERT INTO collaboration_document_update_receipts")) {
        receipt = {
          payload_hash: values[3],
          hash_algorithm: "sha256",
          sequence: String(values[4])
        };
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("INSERT INTO collaboration_event_outbox")) {
        outboxWrites += 1;
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("INSERT INTO collaboration_event_aggregate_sequences")) {
        return { rows: [{ last_sequence: "1" }] };
      }
      return { rows: [], rowCount: 1 };
    },
    release() { calls.push({ sql: "RELEASE" }); }
  };
  const repository = new PostgresDocumentRepository({
    async connect() { return client; }
  });
  const transfer = {
    sessionId: "session-a",
    documentId: "large-doc",
    transferId: "123e4567-e89b-42d3-a456-426614174000",
    update: new Uint8Array([4, 5, 6]),
    snapshot: new Uint8Array([9, 8, 7]),
    expectedSequence: 0
  };

  const committed = await repository.storeSnapshot(transfer);
  assert.deepEqual(committed, { stored: true, duplicate: false, sequence: 1 });

  // The sender reconnects after the commit but before receiving its ACK.
  // The retry carries the same transfer ID and bytes, while its local replica
  // may still report the pre-commit expected sequence.
  const replayed = await repository.storeSnapshot(transfer);
  assert.deepEqual(replayed, { stored: false, duplicate: true, sequence: 1 });
  assert.equal(snapshotWrites, 1, "a replay must not rewrite the committed snapshot");
  assert.equal(outboxWrites, 1, "a replay must not publish a second durable snapshot event");
  assert.equal(calls.filter((call) => call.sql === "COMMIT").length, 2);
  assert.equal(calls.filter((call) => call.sql === "ROLLBACK").length, 0);

  await assert.rejects(repository.storeSnapshot({
    ...transfer,
    update: new Uint8Array([4, 5, 0])
  }), /different payload/);
  assert.equal(snapshotWrites, 1, "reusing a transfer ID with different bytes must not mutate the snapshot");
  assert.equal(outboxWrites, 1);
});
