import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { subscribePostgresNotifications } from "../src/postgres-notification-listener.js";

function createClient() {
  const client = new EventEmitter();
  client.queries = [];
  client.releaseCalls = [];
  client.query = async (sql) => {
    client.queries.push(sql);
    return { rows: [] };
  };
  client.release = (error) => client.releaseCalls.push(error);
  return client;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test("listener shutdown waits for a reconnect whose pool acquisition is still pending", { timeout: 10000 }, async () => {
  const firstClient = createClient();
  const secondClient = createClient();
  const secondAcquire = deferred();
  let acquireCalls = 0;
  const pool = {
    async connect() {
      acquireCalls += 1;
      if (acquireCalls === 1) return firstClient;
      return secondAcquire.promise;
    }
  };

  const unsubscribe = await subscribePostgresNotifications(pool, {
    channels: ["collaboration_events"],
    listener() {},
    reconnectDelayMs: 1,
    maxReconnectDelayMs: 1
  });

  firstClient.emit("error", new Error("simulated LISTEN connection loss"));
  const reconnectStarted = await new Promise((resolve) => {
    const poll = () => {
      if (acquireCalls === 2) resolve(true);
      else setTimeout(poll, 1);
    };
    poll();
  });
  assert.equal(reconnectStarted, true);

  let closeSettled = false;
  const closing = unsubscribe().then(() => { closeSettled = true; });
  await Promise.resolve();
  assert.equal(closeSettled, false, "shutdown must join the in-flight pool acquisition");

  secondAcquire.resolve(secondClient);
  await closing;
  assert.equal(secondClient.releaseCalls.length, 1,
    "a client acquired after shutdown begins must be released without LISTEN registration");
  assert.equal(secondClient.queries.length, 0);
  assert.equal(firstClient.releaseCalls.length, 1);
  assert.equal(firstClient.listenerCount("notification"), 0);
});

test("listener shutdown waits for reconnect reconciliation before releasing its client", { timeout: 10000 }, async () => {
  const firstClient = createClient();
  const secondClient = createClient();
  const reconnectGate = deferred();
  let acquireCalls = 0;
  const pool = {
    async connect() {
      acquireCalls += 1;
      return acquireCalls === 1 ? firstClient : secondClient;
    }
  };

  const unsubscribe = await subscribePostgresNotifications(pool, {
    channels: ["collaboration_events"],
    listener() {},
    reconnectDelayMs: 1,
    maxReconnectDelayMs: 1,
    onReconnect: async () => {
      await reconnectGate.promise;
    }
  });

  firstClient.emit("error", new Error("simulated LISTEN connection loss"));
  await new Promise((resolve) => {
    const poll = () => acquireCalls === 2 ? resolve() : setTimeout(poll, 1);
    poll();
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(secondClient.queries, ["LISTEN collaboration_events"]);

  let closeSettled = false;
  const closing = unsubscribe().then(() => { closeSettled = true; });
  await Promise.resolve();
  assert.equal(closeSettled, false, "shutdown must wait for reconnect reconciliation");

  reconnectGate.resolve();
  await closing;
  assert.equal(secondClient.releaseCalls.length, 1);
  assert.equal(secondClient.listenerCount("notification"), 0);
  assert.deepEqual(secondClient.queries, ["LISTEN collaboration_events"]);
});


test("listener shutdown drains asynchronous notification callbacks before releasing its client", { timeout: 10000 }, async () => {
  const client = createClient();
  const callbackGate = deferred();
  const callbackStarted = deferred();
  const pool = { async connect() { return client; } };

  const unsubscribe = await subscribePostgresNotifications(pool, {
    channels: ["collaboration_events"],
    listener: async () => {
      callbackStarted.resolve();
      await callbackGate.promise;
    }
  });

  client.emit("notification", {
    channel: "collaboration_events",
    payload: JSON.stringify({ type: "document.updated" })
  });
  await callbackStarted.promise;

  let closeSettled = false;
  const closing = unsubscribe().then(() => { closeSettled = true; });
  await Promise.resolve();
  assert.equal(closeSettled, false,
    "unsubscribe must wait for a notification callback already using persistence");
  assert.deepEqual(client.queries, ["LISTEN collaboration_events"]);
  assert.equal(client.releaseCalls.length, 0,
    "the dedicated listener client must remain checked out until callbacks drain");

  callbackGate.resolve();
  await closing;
  assert.deepEqual(client.queries, [
    "LISTEN collaboration_events",
    "UNLISTEN collaboration_events"
  ]);
  assert.equal(client.releaseCalls.length, 1);
  assert.equal(client.listenerCount("notification"), 0);
});
