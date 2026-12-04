import test from "node:test";
import assert from "node:assert/strict";
import { createEnvelope, validateEnvelope, PROTOCOL_VERSION } from "../packages/protocol/src/index.js";

const validInput = {
  type: "session.join",
  sessionId: "session-1",
  senderId: "user-1",
  messageId: "message-1",
  sentAt: "2026-11-29T12:00:00.000Z",
  payload: { participantId: "user-1", displayName: "Luca" }
};

test("creates a valid versioned envelope", () => {
  const envelope = createEnvelope(validInput);
  assert.equal(envelope.protocolVersion, PROTOCOL_VERSION);
  assert.equal(validateEnvelope(envelope).valid, true);
});

test("rejects unsupported protocol versions", () => {
  const result = validateEnvelope({ ...createEnvelope(validInput), protocolVersion: 99 });
  assert.equal(result.valid, false);
  assert.ok(result.errors.includes("Unsupported protocolVersion."));
});

test("rejects unknown message types", () => {
  const result = validateEnvelope({ ...createEnvelope(validInput), type: "terminal.execute" });
  assert.equal(result.valid, false);
});

test("rejects malformed document updates", () => {
  const result = validateEnvelope({
    ...createEnvelope(validInput),
    type: "document.update",
    payload: { documentUri: "file:///workspace/a.ts", updateBase64: "not base64!", clientSequence: -1 }
  });
  assert.equal(result.valid, false);
});

test("rejects oversized display names", () => {
  assert.throws(() => createEnvelope({
    ...validInput,
    payload: { participantId: "user-1", displayName: "x".repeat(81) }
  }), TypeError);
});

test("rejects non-canonical timestamps", () => {
  const result = validateEnvelope({ ...createEnvelope(validInput), sentAt: "yesterday" });
  assert.equal(result.valid, false);
});


test("accepts server-sequenced document updates without a client sequence", () => {
  const envelope = createEnvelope({
    ...validInput,
    senderId: "server",
    type: "document.update",
    payload: {
      documentId: "src-main.ts",
      updateBase64: Buffer.from([1, 2, 3]).toString("base64"),
      serverSequence: 42
    }
  });
  assert.equal(validateEnvelope(envelope).valid, true);
});

test("rejects document updates that mix client and server sequence fields", () => {
  const result = validateEnvelope({
    ...createEnvelope({
      ...validInput,
      type: "document.update",
      payload: {
        documentId: "src-main.ts",
        updateBase64: Buffer.from([1, 2, 3]).toString("base64"),
        clientSequence: 1
      }
    }),
    payload: {
      documentId: "src-main.ts",
      updateBase64: Buffer.from([1, 2, 3]).toString("base64"),
      clientSequence: 1,
      serverSequence: 42
    }
  });
  assert.equal(result.valid, false);
});


test("validates server permission change events", () => {
  const envelope = createEnvelope({
    ...validInput,
    type: "permission.changed",
    senderId: "server",
    payload: { participantId: "user-2", role: "viewer" }
  });
  assert.equal(validateEnvelope(envelope).valid, true);
});

test("rejects permission change events with unsupported roles", () => {
  const result = validateEnvelope({
    ...createEnvelope({
      ...validInput,
      type: "permission.changed",
      senderId: "server",
      payload: { participantId: "user-2", role: "editor" }
    }),
    payload: { participantId: "user-2", role: "owner" }
  });
  assert.equal(result.valid, false);
});
