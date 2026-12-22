import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { DocumentAckTracker } = require("../src/document-ack-tracker.js");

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
