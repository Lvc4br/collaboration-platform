import test from "node:test";
import { EventEmitter } from "node:events";
import assert from "node:assert/strict";
import { InMemoryPresenceRepository, PostgresPresenceRepository, PresenceCapacityError } from "../src/presence-repository.js";

const gatewayA = "11111111-1111-4111-8111-111111111111";
const gatewayB = "22222222-2222-4222-8222-222222222222";
const sessionId = "33333333-3333-4333-8333-333333333333";
const participantId = "44444444-4444-4444-8444-444444444444";
const connectionA = "55555555-5555-4555-8555-555555555555";
const connectionB = "66666666-6666-4666-8666-666666666666";

function lease(overrides = {}) {
  return {
    gatewayId: gatewayA,
    connectionId: connectionA,
    sessionId,
    participantId,
    displayName: "Luca",
    role: "editor",
    ...overrides
  };
}

test("in-memory presence aggregates independent gateway connections per participant", async () => {
  const repository = new InMemoryPresenceRepository();
  await repository.joinPresence(lease());
  await repository.joinPresence(lease({ gatewayId: gatewayB, connectionId: connectionB }));

  assert.deepEqual(await repository.listActive({ sessionId }), [{
    participantId, displayName: "Luca", role: "editor", connections: 2, state: "active"
  }]);

  assert.deepEqual(await repository.leavePresence({ gatewayId: gatewayA, connectionId: connectionA }), {
    removed: true, sessionId, participantId
  });
  assert.deepEqual((await repository.listActive({ sessionId })).map((item) => item.connections), [1]);
  assert.deepEqual(await repository.leavePresence({ gatewayId: gatewayA, connectionId: connectionA }), { removed: false });
  assert.deepEqual(await repository.removeGateway({ gatewayId: gatewayB }), 1);
  assert.deepEqual(await repository.listActive({ sessionId }), []);
});

test("in-memory presence heartbeat refreshes only unexpired leases and expiry removes abandoned connections", async () => {
  const repository = new InMemoryPresenceRepository();
  const originalNow = Date.now;
  let now = 1_000_000;
  Date.now = () => now;
  try {
    await repository.joinPresence(lease({ leaseMs: 10_000 }));
    await repository.joinPresence(lease({ connectionId: connectionB, leaseMs: 10_000 }));
    await repository.setAwareness({
      ...lease({ connectionId: connectionB }), documentId: "src-main.ts",
      state: { cursor: { line: 2, character: 1 } }
    });
    assert.deepEqual(await repository.heartbeat({ gatewayId: gatewayA, connectionIds: [connectionA], leaseMs: 20_000 }), [connectionA]);
    now += 15_000;
    assert.deepEqual(await repository.heartbeat({ gatewayId: gatewayA, connectionIds: [connectionA], leaseMs: 20_000 }), [connectionA]);
    now += 21_000;
    assert.deepEqual(await repository.heartbeat({ gatewayId: gatewayA, connectionIds: [connectionA], leaseMs: 20_000 }), []);
    assert.equal(await repository.expireLeases(), 2);
    assert.deepEqual(await repository.listActive({ sessionId }), []);
    assert.deepEqual(await repository.listAwareness({ sessionId, documentId: "src-main.ts" }), []);
  } finally {
    Date.now = originalNow;
  }
});

test("in-memory document awareness is shared across gateways and falls back to another connection", async () => {
  const repository = new InMemoryPresenceRepository();
  const events = [];
  const unsubscribe = await repository.subscribe((event) => events.push(event));
  await repository.joinPresence(lease());
  await repository.joinPresence(lease({ gatewayId: gatewayB, connectionId: connectionB }));

  const awarenessA = {
    ...lease(), documentId: "src-main.ts",
    state: { cursor: { line: 1, character: 2 } }
  };
  const awarenessB = {
    ...lease({ gatewayId: gatewayB, connectionId: connectionB }),
    documentId: "src-main.ts",
    state: { cursor: { line: 8, character: 4 } }
  };
  assert.equal(await repository.setAwareness(awarenessA), true);
  assert.equal(await repository.setAwareness(awarenessB), true);
  assert.deepEqual((await repository.listAwareness({ sessionId, documentId: "src-main.ts" })).map((item) => item.state), [
    awarenessB.state
  ]);

  assert.equal(await repository.removeAwareness({
    gatewayId: gatewayB, connectionId: connectionB, documentId: "src-main.ts"
  }), true);
  assert.deepEqual((await repository.listAwareness({ sessionId, documentId: "src-main.ts" })).map((item) => item.state), [
    awarenessA.state
  ]);

  await repository.leavePresence({ gatewayId: gatewayA, connectionId: connectionA });
  assert.deepEqual(await repository.listAwareness({ sessionId, documentId: "src-main.ts" }), []);
  assert.ok(events.some((event) => event.type === "awareness" && event.documentId === "src-main.ts"));
  await unsubscribe();
});

test("in-memory awareness with identical document IDs remains isolated across sessions", async () => {
  const repository = new InMemoryPresenceRepository();
  const secondSessionId = "77777777-7777-4777-8777-777777777777";
  const secondConnectionId = "88888888-8888-4888-8888-888888888888";
  await repository.joinPresence(lease());
  await repository.joinPresence(lease({
    sessionId: secondSessionId,
    connectionId: secondConnectionId,
    displayName: "Other session"
  }));

  const firstState = { cursor: { line: 1, character: 2 } };
  const secondState = { cursor: { line: 9, character: 4 } };
  assert.equal(await repository.setAwareness({
    ...lease(), documentId: "same-document-id", state: firstState
  }), true);
  assert.equal(await repository.setAwareness({
    ...lease({ sessionId: secondSessionId, connectionId: secondConnectionId }),
    documentId: "same-document-id", state: secondState
  }), true);

  assert.deepEqual(
    (await repository.listAwareness({ sessionId, documentId: "same-document-id" }))
      .map((item) => item.state),
    [firstState]
  );
  assert.deepEqual(
    (await repository.listAwareness({ sessionId: secondSessionId, documentId: "same-document-id" }))
      .map((item) => item.state),
    [secondState]
  );

  await repository.removeAwareness({
    gatewayId: gatewayA, connectionId: connectionA, documentId: "same-document-id"
  });
  assert.deepEqual(
    (await repository.listAwareness({ sessionId: secondSessionId, documentId: "same-document-id" }))
      .map((item) => item.state),
    [secondState],
    "removing awareness in one session must not affect another session with the same document ID"
  );
});

test("in-memory document awareness validates and bounds state payloads", async () => {
  const repository = new InMemoryPresenceRepository();
  await repository.joinPresence(lease());
  await assert.rejects(repository.setAwareness({
    ...lease(), documentId: "bad document", state: {}
  }), /safe identifier/);
  await assert.rejects(repository.setAwareness({
    ...lease(), documentId: "src-main.ts", state: { value: "x".repeat(5000) }
  }), /4096-byte limit/);
  await assert.rejects(repository.setAwareness({
    ...lease(), documentId: "src-main.ts", state: { toJSON() { return "not-an-object"; } }
  }), /serialize to a JSON object/);
});

test("in-memory presence validates identifiers, roles, and bounded lease durations", async () => {
  const repository = new InMemoryPresenceRepository();
  await assert.rejects(repository.joinPresence(lease({ gatewayId: "not-a-uuid" })), /valid UUID/);
  await assert.rejects(repository.joinPresence(lease({ role: "admin" })), /role must be/);
  await assert.rejects(repository.joinPresence(lease({ leaseMs: 1_000 })), /between 10000 and 600000/);
});

test("Postgres presence admission rejects a session closed before the lease transaction", async () => {
  const calls = [];
  const client = {
    async query(sql) {
      calls.push(sql);
      if (sql.includes("FROM collaboration_sessions AS sessions")) return { rows: [], rowCount: 0 };
      return { rows: [], rowCount: 0 };
    },
    release() {}
  };
  const repository = new PostgresPresenceRepository({ async connect() { return client; } });
  await assert.rejects(repository.joinPresence(lease()), {
    code: "PRESENCE_SESSION_UNAVAILABLE"
  });
  assert.ok(calls.some((sql) => sql.includes("FOR SHARE OF sessions, participants")));
  assert.ok(!calls.some((sql) => sql.includes("INSERT INTO collaboration_presence_leases")),
    "a closed or removed participant must never receive a presence lease");
});

test("Postgres presence repository writes lease changes and publishes transactional events", async () => {
  const calls = [];
  const client = {
    async query(sql, values) {
      calls.push({ sql, values });
      if (sql.includes("FROM collaboration_sessions AS sessions")) {
        return { rows: [{ id: sessionId }], rowCount: 1 };
      }
      if (sql.includes("INSERT INTO collaboration_event_aggregate_sequences")) {
        return { rows: [{ last_sequence: "1" }], rowCount: 1 };
      }
      if (sql.includes("UPDATE collaboration_presence_leases")) {
        return { rows: [{ connection_id: connectionA }], rowCount: 1 };
      }
      if (sql.includes("INSERT INTO collaboration_document_awareness_leases")) {
        return { rows: [{ connection_id: connectionA }], rowCount: 1 };
      }
      if (sql.includes("DELETE FROM collaboration_document_awareness_leases")) {
        return { rows: [{ session_id: sessionId, participant_id: participantId }], rowCount: 1 };
      }
      if (sql.includes("WHERE gateway_id = $1 AND connection_id = $2") &&
          sql.includes("RETURNING session_id, participant_id")) {
        return { rows: [{ session_id: sessionId, participant_id: participantId }], rowCount: 1 };
      }
      if (sql.includes("WITH candidates AS") && sql.includes("DELETE FROM collaboration_presence_leases")) {
        return { rows: [
          { session_id: sessionId, participant_id: participantId, connection_id: connectionA },
          { session_id: sessionId, participant_id: participantId, connection_id: connectionB }
        ], rowCount: 2 };
      }
      if (sql.includes("DELETE FROM collaboration_presence_leases") &&
          sql.includes("WHERE gateway_id = $1") && sql.includes("RETURNING session_id, participant_id, connection_id")) {
        return { rows: [
          { session_id: sessionId, participant_id: participantId, connection_id: connectionA },
          { session_id: sessionId, participant_id: participantId, connection_id: connectionB },
          { session_id: sessionId, participant_id: participantId, connection_id: connectionA }
        ], rowCount: 3 };
      }
      return { rows: [], rowCount: 1 };
    },
    release() { calls.push({ sql: "RELEASE" }); }
  };
  const pool = {
    async connect() { return client; },
    async query(sql, values) {
      calls.push({ sql, values });
      if (sql.includes("UPDATE collaboration_presence_leases")) return { rowCount: 1, rows: [{ connection_id: connectionA }] };
      if (sql.includes("GROUP BY leases.participant_id")) {
        return { rows: [{
          participant_id: participantId, display_name: "Luca", role: "editor", connections: 2,
          state: "active", cursor: null
        }] };
      }
      if (sql.includes("DISTINCT ON (awareness.participant_id)")) {
        return { rows: [{
          participant_id: participantId,
          state: { cursor: { line: 3, character: 7 } },
          updated_at: new Date("2026-11-29T00:00:00.000Z")
        }] };
      }
      return { rows: [], rowCount: 1 };
    }
  };
  const repository = new PostgresPresenceRepository(pool);

  assert.deepEqual(await repository.joinPresence(lease()), { joined: true, connectionId: connectionA });
  assert.deepEqual(await repository.leavePresence({ gatewayId: gatewayA, connectionId: connectionA }), {
    removed: true, sessionId, participantId
  });
  assert.deepEqual(await repository.heartbeat({ gatewayId: gatewayA, connectionIds: [connectionA] }), [connectionA]);
  assert.deepEqual(await repository.listActive({ sessionId }), [{
    participantId, displayName: "Luca", role: "editor", connections: 2, state: "active"
  }]);
  assert.equal(await repository.expireLeases(), 2);
  const expiryCall = calls.find((call) => call.sql.includes("WITH candidates AS"));
  assert.deepEqual(expiryCall.values, [500]);
  await assert.rejects(repository.expireLeases({ limit: 0 }), /between 1 and 5000/);
  assert.equal(await repository.removeGateway({ gatewayId: gatewayA }), 3);
  await repository.notifyParticipantRoleChange({ sessionId, participantId, role: "viewer" });
  assert.ok(calls.some((call) =>
    call.sql.includes("UPDATE collaboration_presence_leases") &&
    call.sql.includes("SET role = $3") &&
    call.values[0] === sessionId && call.values[1] === participantId && call.values[2] === "viewer"
  ));
  assert.ok(calls.some((call) =>
    call.sql.includes("pg_notify('collaboration_presence_events'") &&
    JSON.parse(call.values[0]).type === "permission.changed"
  ));
  assert.ok(calls.some((call) =>
    call.sql.includes("INSERT INTO collaboration_event_outbox") &&
    JSON.parse(call.values[3]).change === "role_changed"
  ));
  const awarenessInput = {
    ...lease(), documentId: "src-main.ts",
    state: { cursor: { line: 3, character: 7 } }
  };
  assert.equal(await repository.setAwareness(awarenessInput), true);
  const awarenessInsert = calls.find((call) => call.sql.includes("INSERT INTO collaboration_document_awareness_leases"));
  assert.match(awarenessInsert.sql, /FOR KEY SHARE/,
    "awareness insertion must serialize with concurrent parent-lease deletion");
  assert.equal(await repository.removeAwareness({
    gatewayId: gatewayA, connectionId: connectionA, documentId: "src-main.ts"
  }), true);
  assert.deepEqual(await repository.listAwareness({ sessionId, documentId: "src-main.ts" }), [{
    participantId, state: awarenessInput.state, updatedAt: new Date("2026-11-29T00:00:00.000Z")
  }]);

  const admissionAuthorization = calls.find((call) => call.sql.includes("FROM collaboration_sessions AS sessions"));
  assert.ok(admissionAuthorization, "presence admission must revalidate the active session and participant inside its transaction");
  assert.match(admissionAuthorization.sql, /FOR SHARE OF sessions, participants/,
    "admission must hold locks that serialize with session closure and participant mutation");
  assert.deepEqual(admissionAuthorization.values, [sessionId, participantId, "Luca", "editor"]);
  assert.ok(calls.some((call) => call.sql.includes("INSERT INTO collaboration_presence_leases")));
  assert.ok(calls.some((call) => call.sql.includes("pg_advisory_xact_lock($1, 1)")));
  assert.ok(calls.some((call) => call.sql.includes("pg_advisory_xact_lock_shared($1, 1)")));
  assert.ok(calls.filter((call) => call.sql.includes("pg_notify('collaboration_presence_events'")).length >= 1);
  const awarenessNotifications = calls.filter((call) =>
    call.sql.includes("pg_notify('collaboration_awareness_events'")
  );
  assert.equal(awarenessNotifications.length, 1,
    "the repository publishes awareness creation; migration 006's DELETE trigger publishes removals");
  assert.deepEqual(JSON.parse(awarenessNotifications[0].values[0]), {
    sessionId, documentId: "src-main.ts", participantId, gatewayId: gatewayA
  });
  assert.ok(calls.some((call) =>
    call.sql.includes("DELETE FROM collaboration_document_awareness_leases") &&
    call.sql.includes("RETURNING session_id, participant_id")
  ));
  assert.ok(calls.some((call) => call.sql === "COMMIT"));
  assert.ok(calls.some((call) => call.sql === "RELEASE"));
});


test("Postgres presence subscription validates events and reconnects its dedicated listener", async () => {
  const clients = [];
  const calls = [];
  const repository = new PostgresPresenceRepository({
    async connect() {
      const client = new EventEmitter();
      client.query = async (sql) => { calls.push(sql); return { rows: [] }; };
      client.release = (error) => calls.push(error ? "RELEASE_ERROR" : "RELEASE");
      clients.push(client);
      return client;
    }
  });
  const events = [];
  let reconnected = 0;
  const unsubscribe = await repository.subscribe((event) => events.push(event), {
    reconnectDelayMs: 5,
    maxReconnectDelayMs: 10,
    onReconnect: () => { reconnected += 1; }
  });

  clients[0].emit("notification", {
    channel: "collaboration_presence_events",
    payload: JSON.stringify({ sessionId, participantId })
  });
  clients[0].emit("notification", {
    channel: "collaboration_presence_events",
    payload: JSON.stringify({ sessionId, participantId, type: "permission.changed" })
  });
  clients[0].emit("notification", {
    channel: "collaboration_presence_events",
    payload: JSON.stringify({ sessionId, participantId: "invalid" })
  });
  clients[0].emit("notification", {
    channel: "collaboration_document_events",
    payload: JSON.stringify({ sessionId, participantId })
  });
  clients[0].emit("notification", {
    channel: "collaboration_awareness_events",
    payload: JSON.stringify({ sessionId, participantId, documentId: "src-main.ts", gatewayId: gatewayB, operation: "set" })
  });
  assert.deepEqual(events, [
    { sessionId, participantId },
    { sessionId, participantId, type: "permission.changed" },
    { type: "awareness", sessionId, participantId, documentId: "src-main.ts", gatewayId: gatewayB }
  ]);

  clients[0].emit("error", new Error("listener lost"));
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(clients.length, 2);
  assert.equal(reconnected, 1);
  assert.ok(calls.includes("LISTEN collaboration_presence_events"));
  assert.ok(calls.includes("LISTEN collaboration_awareness_events"));

  await unsubscribe();
  assert.ok(calls.includes("UNLISTEN collaboration_presence_events"));
  assert.ok(calls.includes("UNLISTEN collaboration_awareness_events"));
  assert.equal(calls.filter((item) => item === "RELEASE").length, 1);
});


test("in-memory presence expiry removes only the requested bounded batch", async () => {
  const repository = new InMemoryPresenceRepository();
  const originalNow = Date.now;
  let now = 10_000;
  Date.now = () => now;
  try {
    await repository.joinPresence(lease({ leaseMs: 10_000 }));
    await repository.joinPresence(lease({ connectionId: connectionB, leaseMs: 10_000 }));
    now += 11_000;
    assert.equal(await repository.expireLeases({ limit: 1 }), 1);
    assert.deepEqual(await repository.listActive({ sessionId }), [],
      "expired leases are excluded from active snapshots even while awaiting the next cleanup batch");
    assert.equal(await repository.expireLeases({ limit: 1 }), 1);
    assert.deepEqual(await repository.listActive({ sessionId }), []);
    await assert.rejects(repository.expireLeases({ limit: 5_001 }), /between 1 and 5000/);
  } finally {
    Date.now = originalNow;
  }
});


test("Postgres heartbeat renews only live leases under the shared admission lock", async () => {
  const calls = [];
  const client = {
    async query(sql, values) {
      calls.push({ sql, values });
      if (sql.includes("UPDATE collaboration_presence_leases")) {
        return { rows: [{ connection_id: connectionA }], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    },
    release() { calls.push({ sql: "RELEASE" }); }
  };
  const repository = new PostgresPresenceRepository({
    async connect() { return client; }
  });

  assert.deepEqual(await repository.heartbeat({
    gatewayId: gatewayA, connectionIds: [connectionA, connectionB], leaseMs: 30_000
  }), [connectionA]);
  const lockIndex = calls.findIndex((call) => call.sql.includes("pg_advisory_xact_lock_shared($1, 1)"));
  const updateIndex = calls.findIndex((call) => call.sql.includes("UPDATE collaboration_presence_leases"));
  assert.ok(lockIndex >= 0, "heartbeat must coordinate with exclusive admission and gateway teardown");
  assert.ok(updateIndex > lockIndex, "heartbeat must hold the shared lock before updating leases");
  assert.deepEqual(calls[lockIndex].values, [741923612]);
  assert.deepEqual(calls[updateIndex].values, [gatewayA, [connectionA, connectionB], 30_000]);
  assert.match(calls[updateIndex].sql, /lease_expires_at > clock_timestamp\(\)/,
    "an expired lease must never be resurrected by heartbeat");
  assert.ok(calls.some((call) => call.sql === "COMMIT"));
  assert.ok(calls.some((call) => call.sql === "RELEASE"));
});

test("Postgres presence expiry uses a bounded SKIP LOCKED batch", async () => {
  const calls = [];
  const client = {
    async query(sql, values) {
      calls.push({ sql, values });
      if (sql.includes("WITH candidates AS") && sql.includes("DELETE FROM collaboration_presence_leases")) {
        return { rows: [
          { session_id: sessionId, participant_id: participantId, connection_id: connectionA },
          { session_id: sessionId, participant_id: participantId, connection_id: connectionB },
          { session_id: sessionId, participant_id: participantId, connection_id: connectionA }
        ], rowCount: 3 };
      }
      if (sql.includes("INSERT INTO collaboration_event_aggregate_sequences")) {
        return { rows: [{ last_sequence: "1" }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
    release() { calls.push({ sql: "RELEASE" }); }
  };
  const repository = new PostgresPresenceRepository({
    async connect() { return client; }
  });

  assert.equal(await repository.expireLeases({ limit: 7 }), 3);
  const expiry = calls.find((call) => call.sql.includes("FOR UPDATE SKIP LOCKED"));
  assert.deepEqual(expiry.values, [7]);
  assert.match(expiry.sql, /LIMIT \$1[\s\S]*FOR UPDATE SKIP LOCKED/);
  assert.ok(calls.some((call) =>
    call.sql.includes("INSERT INTO collaboration_event_outbox") &&
    JSON.parse(call.values[3]).change === "expired"
  ), "expiry must append a lifecycle event in the same transaction as lease deletion");
  assert.ok(calls.some((call) =>
    call.sql.includes("pg_notify('collaboration_presence_events'") &&
    JSON.parse(call.values[0]).sessionId === sessionId &&
    JSON.parse(call.values[0]).participantId === participantId
  ), "expiry must notify gateways to refresh participant snapshots");
  assert.ok(calls.some((call) => call.sql === "COMMIT"));
  assert.ok(calls.some((call) => call.sql === "RELEASE"));
  await assert.rejects(repository.expireLeases({ limit: 5_001 }), /between 1 and 5000/);
});

test("Postgres presence migrations cascade lease deletion to awareness and activity and notify awareness consumers", async () => {
  const { readFile } = await import("node:fs/promises");
  const awarenessMigration = await readFile(new URL("../migrations/006_document_awareness_leases.sql", import.meta.url), "utf8");
  const activityMigration = await readFile(new URL("../migrations/007_presence_activity_leases.sql", import.meta.url), "utf8");

  assert.match(awarenessMigration, /REFERENCES collaboration_presence_leases\s*\([\s\S]*?\)\s*ON DELETE CASCADE/,
    "awareness rows must be removed with their exact presence lease");
  assert.match(awarenessMigration, /CREATE TRIGGER collaboration_awareness_lease_delete_notify\s+AFTER DELETE ON collaboration_document_awareness_leases/,
    "awareness deletion must trigger cross-gateway invalidation");
  assert.match(awarenessMigration, /pg_notify\(\s*'collaboration_awareness_events'/,
    "awareness cleanup must publish a transactional notification");
  assert.match(activityMigration, /REFERENCES collaboration_presence_leases\s*\([\s\S]*?\)\s*ON DELETE CASCADE/,
    "activity rows must be removed with their exact presence lease");
});

test("Postgres gateway cleanup takes the admission lock before deleting leases", async () => {
  const calls = [];
  const client = {
    async query(sql, values) {
      calls.push({ sql, values });
      if (sql.includes("DELETE FROM collaboration_presence_leases")) {
        return { rows: [
          { session_id: sessionId, participant_id: participantId, connection_id: connectionA },
          { session_id: sessionId, participant_id: participantId, connection_id: connectionB }
        ], rowCount: 2 };
      }
      if (sql.includes("INSERT INTO collaboration_event_aggregate_sequences")) {
        return { rows: [{ last_sequence: "1" }], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    },
    release() { calls.push({ sql: "RELEASE" }); }
  };
  const repository = new PostgresPresenceRepository({
    async connect() { return client; }
  });

  assert.equal(await repository.removeGateway({ gatewayId: gatewayA }), 2);
  const lockIndex = calls.findIndex((call) => call.sql.includes("pg_advisory_xact_lock($1, 1)"));
  const deleteIndex = calls.findIndex((call) => call.sql.includes("DELETE FROM collaboration_presence_leases"));
  assert.ok(lockIndex >= 0, "gateway cleanup must acquire the shared admission/heartbeat lock");
  assert.ok(deleteIndex > lockIndex, "the lock must be held before leases are deleted");
  assert.deepEqual(calls[lockIndex].values, [741923612]);
  assert.equal(calls.filter((call) => call.sql.includes("INSERT INTO collaboration_event_outbox")).length, 1,
    "multiple removed connections for one participant produce one lifecycle event");
  assert.equal(calls.filter((call) => call.sql.includes("pg_notify('collaboration_presence_events'")).length, 1);
  assert.ok(calls.some((call) => call.sql === "COMMIT"));
  assert.ok(calls.some((call) => call.sql === "RELEASE"));
});

test("Postgres presence subscription fails startup and cancels retry when LISTEN disconnects during setup", async () => {
  const client = new EventEmitter();
  let connects = 0;
  let releases = 0;
  let disconnects = 0;
  client.query = async (sql) => {
    if (sql.startsWith("LISTEN ")) client.emit("error", new Error("connection lost during LISTEN"));
    return { rows: [] };
  };
  client.release = () => { releases += 1; };
  const repository = new PostgresPresenceRepository({
    async connect() { connects += 1; return client; }
  });

  await assert.rejects(repository.subscribe(() => {}, {
    reconnectDelayMs: 1,
    maxReconnectDelayMs: 2,
    onDisconnect: () => { disconnects += 1; }
  }), /lost during setup/);
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(connects, 1, "failed initial subscription must not leave an orphan reconnect timer");
  assert.equal(releases, 1, "the failed dedicated client must be released exactly once");
  assert.equal(disconnects, 1);
});

test("Postgres presence listener retries when reconnect reconciliation fails", async () => {
  const clients = [];
  const repository = new PostgresPresenceRepository({
    async connect() {
      const client = new EventEmitter();
      client.query = async () => ({ rows: [] });
      client.release = () => {};
      clients.push(client);
      return client;
    }
  });
  let healthy = true;
  let reconcileAttempts = 0;
  let resolveHealthy;
  const recovered = new Promise((resolve) => { resolveHealthy = resolve; });
  const keepAlive = setInterval(() => {}, 1_000);
  try {
    const unsubscribe = await repository.subscribe(() => {}, {
      reconnectDelayMs: 1,
      maxReconnectDelayMs: 5,
      onDisconnect: () => { healthy = false; },
      onReconnect: async () => {
        reconcileAttempts += 1;
        if (reconcileAttempts === 1) {
          healthy = true;
          throw new Error("authoritative reconciliation failed");
        }
        healthy = true;
        resolveHealthy();
      }
    });

    clients[0].emit("error", new Error("listener lost"));
    await recovered;
    assert.equal(clients.length, 3);
    assert.equal(reconcileAttempts, 2);
    assert.equal(healthy, true);

    await unsubscribe();
  } finally {
    clearInterval(keepAlive);
  }
});


test("in-memory presence activity is aggregated per participant and falls back to another live connection", async () => {
  const repository = new InMemoryPresenceRepository();
  await repository.joinPresence(lease());
  await repository.joinPresence(lease({ connectionId: connectionB }));

  const firstCursor = { documentUri: "file:///workspace/a.ts", line: 4, character: 9 };
  const secondCursor = { documentUri: "file:///workspace/b.ts", line: 8, character: 2 };
  assert.equal(await repository.setActivity(lease({
    state: "idle", cursor: firstCursor
  })), true);
  assert.equal(await repository.setActivity(lease({
    connectionId: connectionB, state: "focused", cursor: secondCursor
  })), true);

  assert.deepEqual(await repository.listActive({ sessionId }), [{
    participantId, displayName: "Luca", role: "editor", connections: 2,
    state: "focused", cursor: secondCursor
  }]);

  await repository.leavePresence({ gatewayId: gatewayA, connectionId: connectionB });
  assert.deepEqual(await repository.listActive({ sessionId }), [{
    participantId, displayName: "Luca", role: "editor", connections: 1,
    state: "idle", cursor: firstCursor
  }]);

  assert.equal(await repository.setActivity(lease({ state: "active" })), true);
  assert.deepEqual(await repository.listActive({ sessionId }), [{
    participantId, displayName: "Luca", role: "editor", connections: 1, state: "active"
  }]);
  await repository.leavePresence({ gatewayId: gatewayA, connectionId: connectionA });
  assert.deepEqual(await repository.listActive({ sessionId }), []);
});

test("presence activity rejects invalid state and cursor coordinates", async () => {
  const repository = new InMemoryPresenceRepository();
  await repository.joinPresence(lease());
  await assert.rejects(repository.setActivity(lease({ state: "offline" })), /active, idle, or focused/);
  await assert.rejects(repository.setActivity(lease({
    state: "focused", cursor: { documentUri: "file:///a.ts", line: -1, character: 0 }
  })), /non-negative line\/character/);
  await assert.rejects(repository.setActivity(lease({
    state: "focused", cursor: { documentUri: "x".repeat(2049), line: 0, character: 0 }
  })), /non-negative line\/character/);
  await repository.leavePresence({ gatewayId: gatewayA, connectionId: connectionA });
  assert.equal(await repository.setActivity(lease({ state: "idle" })), false);
});

test("Postgres presence activity writes a lease-bound state and returns aggregated activity", async () => {
  const calls = [];
  const client = {
    async query(sql, values) {
      calls.push({ sql, values });
      if (sql.includes("INSERT INTO collaboration_presence_activity_leases")) {
        return { rows: [{ connection_id: connectionA }], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    },
    release() { calls.push({ sql: "RELEASE" }); }
  };
  const pool = {
    async connect() { return client; },
    async query(sql, values) {
      calls.push({ sql, values });
      if (sql.includes("WITH activity AS")) {
        return { rows: [{
          participant_id: participantId, display_name: "Luca", role: "editor",
          connections: 2, state: "idle",
          cursor: { documentUri: "file:///workspace/a.ts", line: 4, character: 9 }
        }] };
      }
      return { rows: [], rowCount: 1 };
    }
  };
  const repository = new PostgresPresenceRepository(pool);
  const cursor = { documentUri: "file:///workspace/a.ts", line: 4, character: 9 };

  assert.equal(await repository.setActivity(lease({ state: "idle", cursor })), true);
  assert.deepEqual(await repository.listActive({ sessionId }), [{
    participantId, displayName: "Luca", role: "editor", connections: 2,
    state: "idle", cursor
  }]);

  const insert = calls.find((call) => call.sql.includes("INSERT INTO collaboration_presence_activity_leases"));
  assert.deepEqual(insert.values, [gatewayA, connectionA, sessionId, participantId, "idle", JSON.stringify(cursor)]);
  assert.ok(insert.sql.includes("WHERE EXISTS"));
  assert.match(insert.sql, /FOR KEY SHARE/,
    "activity insertion must serialize with concurrent parent-lease deletion");
  assert.ok(calls.some((call) => call.sql.includes("pg_notify('collaboration_presence_events'")));
  assert.ok(calls.some((call) => call.sql.includes("DISTINCT ON (activity.participant_id)")));
  assert.ok(calls.some((call) => call.sql === "COMMIT"));
  assert.ok(calls.some((call) => call.sql === "RELEASE"));
});


test("in-memory participant rate limits are shared across connections and expire by fixed window", async () => {
  const repository = new InMemoryPresenceRepository();
  const originalNow = Date.now;
  let now = 120_000;
  Date.now = () => now;
  try {
    assert.equal(await repository.consumeRateLimit({
      sessionId, participantId, eventType: "presence.update", limit: 2
    }), true);
    assert.equal(await repository.consumeRateLimit({
      sessionId, participantId, eventType: "presence.update", limit: 2
    }), true);
    assert.equal(await repository.consumeRateLimit({
      sessionId, participantId, eventType: "presence.update", limit: 2
    }), false);
    assert.equal(await repository.consumeRateLimit({
      sessionId, participantId, eventType: "document.update", limit: 1
    }), true);
    now += 120_001;
    assert.equal(await repository.pruneRateLimitBuckets({ limit: 10 }), 2);
    assert.equal(await repository.consumeRateLimit({
      sessionId, participantId, eventType: "presence.update", limit: 2
    }), true);
  } finally {
    Date.now = originalNow;
  }
});

test("shared-terminal realtime events have validated distributed rate-limit buckets", async () => {
  const repository = new InMemoryPresenceRepository();
  const eventTypes = [
    "terminal.request", "terminal.grant", "terminal.deny", "terminal.input",
    "terminal.output", "terminal.resize", "terminal.close", "terminal.exit"
  ];
  for (const eventType of eventTypes) {
    assert.equal(await repository.consumeRateLimit({
      sessionId, participantId, eventType, limit: 2
    }), true, `expected ${eventType} to have a supported rate-limit bucket`);
  }
});

test("Postgres participant rate limits use atomic minute buckets and bounded cleanup", async () => {
  const calls = [];
  let consumed = 0;
  const pool = {
    async connect() {
      return { async query() { return { rows: [], rowCount: 1 }; }, release() {} };
    },
    async query(sql, values) {
      calls.push({ sql, values });
      if (sql.includes("INSERT INTO collaboration_realtime_rate_limit_buckets")) {
        consumed += 1;
        return consumed <= 2 ? { rows: [{ hit_count: consumed }] } : { rows: [] };
      }
      if (sql.includes("WITH expired AS")) return { rows: [{ removed_count: 3 }] };
      return { rows: [], rowCount: 1 };
    }
  };
  const repository = new PostgresPresenceRepository(pool);
  const input = { sessionId, participantId, eventType: "presence.update", limit: 2 };

  assert.equal(await repository.consumeRateLimit(input), true);
  assert.equal(await repository.consumeRateLimit(input), true);
  assert.equal(await repository.consumeRateLimit(input), false);
  assert.equal(await repository.pruneRateLimitBuckets({ limit: 25 }), 3);
  const consume = calls.find((call) => call.sql.includes("INSERT INTO collaboration_realtime_rate_limit_buckets"));
  assert.deepEqual(consume.values, [sessionId, participantId, "presence.update", 2]);
  assert.ok(consume.sql.includes("date_trunc('minute'"));
  assert.ok(consume.sql.includes("AT TIME ZONE 'UTC'"));
  assert.ok(consume.sql.includes("ON CONFLICT"));
  assert.ok(consume.sql.includes("hit_count < $4"));
  const prune = calls.find((call) => call.sql.includes("WITH expired AS"));
  assert.deepEqual(prune.values, [25]);
  assert.ok(prune.sql.includes("FOR UPDATE SKIP LOCKED"));
  await assert.rejects(repository.consumeRateLimit({ ...input, eventType: "session.leave" }), /supported realtime/);
  await assert.rejects(repository.pruneRateLimitBuckets({ limit: 5_001 }), /between 1 and 5000/);
});


test("in-memory admission enforces session and global caps across gateways", async () => {
  const repository = new InMemoryPresenceRepository();
  await repository.joinPresence({
    ...lease(), maxConnectionsPerSession: 1, maxTotalConnections: 10
  });
  await assert.rejects(
    repository.joinPresence({
      ...lease({ gatewayId: gatewayB, connectionId: connectionB }),
      maxConnectionsPerSession: 1, maxTotalConnections: 10
    }),
    (error) => error instanceof PresenceCapacityError &&
      error.code === "PRESENCE_CAPACITY_REACHED" && error.scope === "session"
  );
  await repository.leavePresence({ gatewayId: gatewayA, connectionId: connectionA });

  await repository.joinPresence({
    ...lease(), maxConnectionsPerSession: 10, maxTotalConnections: 1
  });
  await assert.rejects(
    repository.joinPresence({
      ...lease({
        gatewayId: gatewayB, connectionId: connectionB,
        sessionId: "77777777-7777-4777-8777-777777777777",
        participantId: "88888888-8888-4888-8888-888888888888"
      }),
      maxConnectionsPerSession: 10, maxTotalConnections: 1
    }),
    (error) => error instanceof PresenceCapacityError && error.scope === "global"
  );
  await assert.rejects(repository.joinPresence({
    ...lease({ gatewayId: gatewayB, connectionId: connectionB }),
    maxConnectionsPerSession: 1001, maxTotalConnections: 500
  }), /between 1 and 1000/);
  await assert.rejects(repository.joinPresence({
    ...lease({ gatewayId: gatewayB, connectionId: connectionB }),
    maxConnectionsPerSession: 32, maxTotalConnections: 5001
  }), /between 1 and 5000/);
});


test("PostgreSQL admission serializes capacity checks and reports the exceeded scope", async () => {
  const queries = [];
  const client = new EventEmitter();
  client.query = async (sql) => {
    queries.push(sql);
    if (sql.includes("COUNT(*)::int AS total")) {
      return { rows: [{ total: 12, session_total: 1 }] };
    }
    return { rows: [] };
  };
  client.release = () => {};
  const repository = new PostgresPresenceRepository({
    connect: async () => client,
    query: async () => ({ rows: [] })
  });
  await assert.rejects(
    repository.joinPresence({
      ...lease(), maxConnectionsPerSession: 1, maxTotalConnections: 20
    }),
    (error) => error instanceof PresenceCapacityError && error.scope === "session"
  );
  assert.ok(queries.some((sql) => sql.includes("pg_advisory_xact_lock")));
  assert.ok(queries.some((sql) => sql.includes("COUNT(*) FILTER")));
});



test("in-memory presence publishes participant permission change notifications", async () => {
  const repository = new InMemoryPresenceRepository();
  const events = [];
  await repository.joinPresence(lease());
  const unsubscribe = await repository.subscribe((event) => events.push(event));
  await repository.notifyParticipantRoleChange({ sessionId, participantId, role: "viewer" });
  assert.deepEqual(events, [{ type: "permission.changed", sessionId, participantId }]);
  assert.equal((await repository.listActive({ sessionId }))[0].role, "viewer");
  await unsubscribe();
});

test("Postgres presence repository can disable outbox writes while retaining LISTEN notifications", async () => {
  const calls = [];
  const client = {
    async query(sql, values = []) {
      calls.push({ sql, values });
      return { rows: [], rowCount: 1 };
    },
    release() {}
  };
  const repository = new PostgresPresenceRepository({
    async connect() { return client; }
  }, { outboxEnabled: false });
  const input = lease();
  await repository.notifyParticipantRoleChange({
    sessionId: input.sessionId, participantId: input.participantId, role: "editor"
  });
  assert.ok(calls.some((call) => call.sql.includes("UPDATE collaboration_presence_leases")));
  assert.ok(calls.some((call) => call.sql.includes("pg_notify('collaboration_presence_events'")));
  assert.equal(calls.some((call) => call.sql.includes("INSERT INTO collaboration_event_outbox")), false);
});


test("in-memory lease expiry removes only the expired connection activity and awareness", async () => {
  const repository = new InMemoryPresenceRepository();
  const originalNow = Date.now;
  let now = 2_000_000;
  Date.now = () => now;
  try {
    const first = lease({ leaseMs: 10_000 });
    const second = lease({ gatewayId: gatewayB, connectionId: connectionB, leaseMs: 30_000 });
    await repository.joinPresence(first);
    await repository.joinPresence(second);

    const documentId = "src-main.ts";
    await repository.setActivity({
      ...first, state: "focused",
      cursor: { documentUri: "file:///workspace/first.ts", line: 2, character: 1 }
    });
    await repository.setActivity({
      ...second, state: "idle",
      cursor: { documentUri: "file:///workspace/second.ts", line: 8, character: 3 }
    });
    await repository.setAwareness({
      ...first, documentId, state: { cursor: { line: 2, character: 1 } }
    });
    await repository.setAwareness({
      ...second, documentId, state: { cursor: { line: 8, character: 3 } }
    });

    now += 11_000;
    assert.equal(await repository.expireLeases({ limit: 1 }), 1);
    assert.deepEqual(await repository.listActive({ sessionId }), [{
      participantId, displayName: "Luca", role: "editor", connections: 1,
      state: "idle",
      cursor: { documentUri: "file:///workspace/second.ts", line: 8, character: 3 }
    }]);
    assert.deepEqual(await repository.listAwareness({ sessionId, documentId }), [{
      participantId, state: { cursor: { line: 8, character: 3 } },
      updatedAt: now - 11_000 + 1
    }].map(({ updatedAt, ...item }) => item),
    "awareness from the expired connection must be invisible while the surviving connection remains visible");

    assert.equal(await repository.setActivity({ ...first, state: "focused" }), false);
    assert.equal(await repository.setAwareness({
      ...first, documentId, state: { cursor: { line: 99, character: 0 } }
    }), false);
  } finally {
    Date.now = originalNow;
  }
});

test("in-memory gateway removal clears only that gateway activity and awareness leases", async () => {
  const repository = new InMemoryPresenceRepository();
  const first = lease();
  const second = lease({ gatewayId: gatewayB, connectionId: connectionB });
  await repository.joinPresence(first);
  await repository.joinPresence(second);

  for (const [connection, state] of [
    [first, "focused"],
    [second, "idle"]
  ]) {
    assert.equal(await repository.setActivity({
      ...connection,
      state,
      cursor: { documentUri: "file:///workspace/main.js", line: state === "idle" ? 8 : 2, character: 1 }
    }), true);
    assert.equal(await repository.setAwareness({
      ...connection,
      documentId: "src-main.ts",
      state: { cursor: { line: state === "idle" ? 8 : 2, character: 1 } }
    }), true);
  }

  assert.equal(await repository.removeGateway({ gatewayId: gatewayA }), 1);
  assert.deepEqual(await repository.listActive({ sessionId }), [{
    participantId,
    displayName: "Luca",
    role: "editor",
    connections: 1,
    state: "idle",
    cursor: { documentUri: "file:///workspace/main.js", line: 8, character: 1 }
  }]);
  const remainingAwareness = await repository.listAwareness({ sessionId, documentId: "src-main.ts" });
  assert.equal(remainingAwareness.length, 1);
  assert.deepEqual(remainingAwareness[0].state, { cursor: { line: 8, character: 1 } });

  assert.equal(await repository.removeGateway({ gatewayId: gatewayB }), 1);
  assert.deepEqual(await repository.listActive({ sessionId }), []);
  assert.deepEqual(await repository.listAwareness({ sessionId, documentId: "src-main.ts" }), []);
});
