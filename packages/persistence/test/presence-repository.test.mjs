import test from "node:test";
import { EventEmitter } from "node:events";
import assert from "node:assert/strict";
import { InMemoryPresenceRepository, PostgresPresenceRepository } from "../src/presence-repository.js";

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
    const { connectionId } = await repository.joinPresence(lease({ leaseMs: 10_000 }));
    assert.deepEqual(await repository.heartbeat({
      gatewayId: gatewayA, connectionIds: [connectionId], leaseMs: 20_000
    }), [connectionId]);
    now += 15_000;
    assert.deepEqual(await repository.heartbeat({
      gatewayId: gatewayA, connectionIds: [connectionId], leaseMs: 20_000
    }), [connectionId]);
    now += 21_000;
    assert.deepEqual(await repository.heartbeat({
      gatewayId: gatewayA, connectionIds: [connectionId], leaseMs: 20_000
    }), []);
    assert.equal(await repository.expireLeases(), 1);
    assert.deepEqual(await repository.listActive({ sessionId }), []);
  } finally {
    Date.now = originalNow;
  }
});

test("in-memory presence validates identifiers, roles, and bounded lease durations", async () => {
  const repository = new InMemoryPresenceRepository();
  await assert.rejects(repository.joinPresence(lease({ gatewayId: "not-a-uuid" })), /valid UUID/);
  await assert.rejects(repository.joinPresence(lease({ role: "admin" })), /role must be/);
  await assert.rejects(repository.joinPresence(lease({ leaseMs: 1_000 })), /between 10000 and 600000/);
});

test("Postgres presence repository writes lease changes and publishes transactional events", async () => {
  const calls = [];
  const client = {
    async query(sql, values) {
      calls.push({ sql, values });
      if (sql.includes("WHERE gateway_id = $1 AND connection_id = $2") &&
          sql.includes("RETURNING session_id, participant_id")) {
        return { rows: [{ session_id: sessionId, participant_id: participantId }], rowCount: 1 };
      }
      if (sql.includes("SELECT COUNT(*)::int AS expired_count FROM expired")) {
        return { rows: [{ expired_count: 2 }] };
      }
      if (sql.includes("DELETE FROM collaboration_presence_leases") &&
          sql.includes("WHERE gateway_id = $1") && sql.includes("RETURNING connection_id")) {
        return { rows: [{ connection_id: connectionA }, { connection_id: connectionB }, { connection_id: connectionA }], rowCount: 3 };
      }
      return { rows: [], rowCount: 1 };
    },
    release() { calls.push({ sql: "RELEASE" }); }
  };
  const pool = {
    async connect() { return client; },
    async query(sql, values) {
      calls.push({ sql, values });
      if (sql.includes("UPDATE collaboration_presence_leases")) {
        return { rowCount: 1, rows: [{ connection_id: connectionA }] };
      }
      if (sql.includes("GROUP BY leases.participant_id")) {
        return { rows: [{
          participant_id: participantId, display_name: "Luca", role: "editor", connections: 2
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
  assert.deepEqual(await repository.heartbeat({
    gatewayId: gatewayA, connectionIds: [connectionA]
  }), [connectionA]);
  assert.deepEqual(await repository.listActive({ sessionId }), [{
    participantId, displayName: "Luca", role: "editor", connections: 2, state: "active"
  }]);
  assert.equal(await repository.expireLeases(), 2);
  assert.equal(await repository.removeGateway({ gatewayId: gatewayA }), 3);

  assert.ok(calls.some((call) => call.sql.includes("INSERT INTO collaboration_presence_leases")));
  assert.ok(calls.filter((call) => call.sql.includes("pg_notify('collaboration_presence_events'")).length >= 2);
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
    payload: JSON.stringify({ sessionId, participantId: "invalid" })
  });
  clients[0].emit("notification", {
    channel: "collaboration_document_events",
    payload: JSON.stringify({ sessionId, participantId })
  });
  assert.deepEqual(events, [{ sessionId, participantId }]);

  clients[0].emit("error", new Error("listener lost"));
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(clients.length, 2);
  assert.equal(reconnected, 1);
  assert.ok(calls.includes("LISTEN collaboration_presence_events"));

  await unsubscribe();
  assert.ok(calls.includes("UNLISTEN collaboration_presence_events"));
  assert.equal(calls.filter((item) => item === "RELEASE").length, 1);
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
