import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { DocumentAckTracker } = require("../src/document-ack-tracker.js");
const WebSocket = require("ws");

test("ACK tracker resolves only the matching operation and socket", async () => {
  const tracker = new DocumentAckTracker({ timeoutMs: 100 });
  const socket = {};
  const result = tracker.wait("operation-1", socket, async () => true);
  await Promise.resolve();
  assert.equal(tracker.settle("operation-1", {}, true), false);
  assert.equal(tracker.settle("operation-1", socket, true), true);
  assert.equal(await result, true);
  assert.equal(tracker.pending.size, 0);
});

test("ACK timeout settles false while the socket remains available", async () => {
  const tracker = new DocumentAckTracker({ timeoutMs: 10 });
  const socket = { readyState: 1 };
  const result = tracker.wait("operation-timeout", socket, async () => true);
  assert.equal(await result, false);
  assert.equal(socket.readyState, 1);
  assert.equal(tracker.pending.size, 0);
});

test("duplicate waits are rejected while a timed-out operation can be retried", async () => {
  const tracker = new DocumentAckTracker({ timeoutMs: 12 });
  const socket = {};
  let releaseSend;
  const firstAttempt = tracker.wait("same-operation-id", socket, () => new Promise(resolve => {
    releaseSend = resolve;
  }));
  const duplicateAttempt = tracker.wait("same-operation-id", socket, async () => true);
  assert.equal(await duplicateAttempt, false);
  assert.equal(tracker.pending.size, 1);

  assert.equal(await firstAttempt, false);
  releaseSend?.(true);

  const retryAttempt = tracker.wait("same-operation-id", socket, async () => true);
  await Promise.resolve();
  assert.equal(tracker.settle("same-operation-id", socket, true), true);
  assert.equal(await retryAttempt, true);
});

test("closing a superseded socket cannot settle an operation owned by its replacement", async () => {
  const tracker = new DocumentAckTracker({ timeoutMs: 100 });
  const oldSocket = {};
  const currentSocket = {};
  const oldAttempt = tracker.wait("operation-2", oldSocket, async () => true);
  assert.equal(tracker.settleSocket(oldSocket, false), 1);
  assert.equal(await oldAttempt, false);

  const currentAttempt = tracker.wait("operation-2", currentSocket, async () => true);
  await Promise.resolve();
  assert.equal(tracker.settleSocket(oldSocket, false), 0);
  assert.equal(tracker.pending.size, 1);
  assert.equal(tracker.settle("operation-2", currentSocket, true), true);
  assert.equal(await currentAttempt, true);
});

test("clear resolves all pending ACKs as unsuccessful", async () => {
  const tracker = new DocumentAckTracker({ timeoutMs: 100 });
  const socket = {};
  const first = tracker.wait("one", socket, async () => true);
  const second = tracker.wait("two", socket, async () => true);
  await Promise.resolve();
  tracker.clear();
  assert.deepEqual(await Promise.all([first, second]), [false, false]);
  assert.equal(tracker.pending.size, 0);
});


test("real WebSocket ACK timeout preserves the connection and accepts a delayed idempotent ACK on retry", async (t) => {
  const server = new WebSocket.Server({ port: 0, host: "127.0.0.1" });
  await new Promise((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  t.after(() => server.close());

  const tracker = new DocumentAckTracker({ timeoutMs: 35 });
  let firstOperationId;
  let receivedCount = 0;
  let retryUsedSameId = false;
  let releaseFirstRequest;
  const firstRequest = new Promise(resolve => { releaseFirstRequest = resolve; });

  server.on("connection", (peer) => {
    peer.on("message", (raw) => {
      const message = JSON.parse(raw.toString());
      receivedCount += 1;
      if (receivedCount === 1) {
        firstOperationId = message.payload.operationId;
        releaseFirstRequest();
        return;
      }
      retryUsedSameId = message.payload.operationId === firstOperationId;
      peer.send(JSON.stringify({
        type: "document.update.ack",
        payload: { operationId: firstOperationId, serverSequence: 7 }
      }));
    });
  });

  const address = server.address();
  const client = new WebSocket(`ws://127.0.0.1:${address.port}`);
  await new Promise((resolve, reject) => {
    client.once("open", resolve);
    client.once("error", reject);
  });
  t.after(() => client.close());

  client.on("message", (raw) => tracker.handleFrame(raw, client));

  const operationId = "123e4567-e89b-42d3-a456-426614174099";
  const sendAttempt = () => new Promise((resolve, reject) => {
    client.send(JSON.stringify({
      type: "document.update",
      payload: { operationId, documentId: "doc-1", updateBase64: "AQ==" }
    }), (error) => error ? reject(error) : resolve(true));
  });

  const firstResult = tracker.wait(operationId, client, sendAttempt);
  await firstRequest;
  assert.equal(await firstResult, false, "missing ACK must time out");
  assert.equal(client.readyState, WebSocket.OPEN, "ACK timeout must not close the WebSocket");

  const retryResult = tracker.wait(operationId, client, sendAttempt);
  assert.equal(await retryResult, true, "the delayed ACK for the idempotent operation confirms its retry");
  assert.equal(receivedCount, 2);
  assert.equal(retryUsedSameId, true, "retry must retain the original idempotency operation ID");
  assert.equal(tracker.pending.size, 0);
});


test("rejection and protocol error frames settle only their matching operation", () => {
  const tracker = new DocumentAckTracker({ timeoutMs: 100 });
  const socket = {};
  let rejected;
  let protocolError;
  const rejectedWait = tracker.wait("rejected-op", socket, async () => true).then(value => { rejected = value; });
  const errorWait = tracker.wait("protocol-op", socket, async () => true).then(value => { protocolError = value; });

  tracker.handleEvent({ type: "document.update.rejected", payload: { operationId: "rejected-op" } }, socket);
  tracker.handleEvent({ type: "protocol.error", payload: { operationId: "protocol-op" } }, socket);

  return Promise.all([rejectedWait, errorWait]).then(() => {
    assert.equal(rejected, false);
    assert.equal(protocolError, false);
    assert.equal(tracker.pending.size, 0);
  });
});
