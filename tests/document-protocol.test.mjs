import test from "node:test";
import assert from "node:assert/strict";
import { createEnvelope, validateEnvelope, MAX_DOCUMENT_UPDATE_BYTES } from "../packages/protocol/src/index.js";

const envelope = (type, payload) => ({
  protocolVersion: 1,
  messageId: "message-1",
  sessionId: "session-1",
  senderId: "participant-1",
  sentAt: "2026-11-29T12:00:00.000Z",
  type,
  payload
});

test("document lifecycle and sync messages accept valid payloads", () => {
  const cases = [
    ["document.open", { documentId: "doc-1", path: "src/index.js" }],
    ["document.sync.request", { documentId: "doc-1", stateVectorBase64: "AQ==" }],
    ["document.sync.response", { documentId: "doc-1", stateVectorBase64: "AQ==", updateBase64: "AQ==" }],
    ["document.update", { documentId: "doc-1", updateBase64: "AQ==", clientSequence: 0 }],
    ["document.awareness", { documentId: "doc-1", state: { cursor: { line: 0, character: 2 }, selection: { anchorLine: 0, anchorCharacter: 1, activeLine: 0, activeCharacter: 2 } } }],
    ["document.close", { documentId: "doc-1" }]
  ];

  for (const [type, payload] of cases) {
    assert.equal(validateEnvelope(envelope(type, payload)).valid, true, type);
  }
});

test("document messages reject unsafe identifiers and malformed base64", () => {
  assert.equal(validateEnvelope(envelope("document.open", { documentId: "../secrets" })).valid, false);
  assert.equal(validateEnvelope(envelope("document.update", {
    documentId: "doc-1", updateBase64: "not base64!", clientSequence: 1
  })).valid, false);
  assert.equal(validateEnvelope(envelope("document.sync.request", {
    documentId: "doc-1", stateVectorBase64: "AQ"
  })).valid, false);
});

test("document update payload is bounded to the configured binary limit", () => {
  const tooLarge = Buffer.alloc(MAX_DOCUMENT_UPDATE_BYTES + 1).toString("base64");
  const result = validateEnvelope(envelope("document.update", {
    documentId: "doc-1", updateBase64: tooLarge, clientSequence: 1
  }));
  assert.equal(result.valid, false);
});

test("document update sequence must be a non-negative safe integer", () => {
  for (const clientSequence of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(validateEnvelope(envelope("document.update", {
      documentId: "doc-1", updateBase64: "AQ==", clientSequence
    })).valid, false);
  }
});

test("createEnvelope rejects malformed document messages", () => {
  assert.throws(() => createEnvelope({
    type: "document.update",
    sessionId: "session-1",
    senderId: "participant-1",
    messageId: "message-1",
    payload: { documentId: "doc-1", updateBase64: "!", clientSequence: 1 }
  }), /Invalid payload/);
});


test("chunked document transfer lifecycle messages accept bounded payloads", () => {
  const transferId = "123e4567-e89b-42d3-a456-426614174000";
  const cases = [
    ["document.transfer.start", { documentId: "doc-1", transferId, totalBytes: 1024, chunkSize: 48 * 1024, sha256: "a".repeat(64) }],
    ["document.transfer.chunk", { documentId: "doc-1", transferId, chunkIndex: 0, dataBase64: Buffer.alloc(48 * 1024).toString("base64") }],
    ["document.transfer.complete", { documentId: "doc-1", transferId }],
    ["document.transfer.abort", { documentId: "doc-1", transferId }]
  ];
  for (const [type, payload] of cases) assert.equal(validateEnvelope(envelope(type, payload)).valid, true, type);
});

test("chunked transfer protocol rejects oversized or malformed declarations", () => {
  const transferId = "123e4567-e89b-42d3-a456-426614174000";
  assert.equal(validateEnvelope(envelope("document.transfer.start", {
    documentId: "doc-1", transferId, totalBytes: 16 * 1024 * 1024 + 1, chunkSize: 1024, sha256: "a".repeat(64)
  })).valid, false);
  assert.equal(validateEnvelope(envelope("document.transfer.start", {
    documentId: "doc-1", transferId: "not-a-uuid", totalBytes: 1024, chunkSize: 1024, sha256: "a".repeat(64)
  })).valid, false);
  assert.equal(validateEnvelope(envelope("document.transfer.chunk", {
    documentId: "doc-1", transferId, chunkIndex: -1, dataBase64: "AQ=="
  })).valid, false);
  assert.equal(validateEnvelope(envelope("document.transfer.chunk", {
    documentId: "doc-1", transferId, chunkIndex: 0, dataBase64: Buffer.alloc(48 * 1024 + 1).toString("base64")
  })).valid, false);
});


test("chunked sync start optionally carries a bounded server state vector", () => {
  const transferId = "123e4567-e89b-42d3-a456-426614174000";
  assert.equal(validateEnvelope(envelope("document.transfer.start", {
    documentId: "doc-1", transferId, totalBytes: 100000, chunkSize: 48 * 1024,
    sha256: "a".repeat(64), syncStateVectorBase64: "AQ=="
  })).valid, true);
  assert.equal(validateEnvelope(envelope("document.transfer.start", {
    documentId: "doc-1", transferId, totalBytes: 100000, chunkSize: 48 * 1024,
    sha256: "a".repeat(64), syncStateVectorBase64: "not base64"
  })).valid, false);
});


test("document awareness removal validates participant and document identifiers", () => {
  assert.equal(validateEnvelope(envelope("document.awareness.remove", {
    documentId: "doc-1", participantId: "participant-1"
  })).valid, true);
  assert.equal(validateEnvelope(envelope("document.awareness.remove", {
    documentId: "doc-1", participantId: "../other"
  })).valid, false);
});


test("document awareness accepts bounded Yjs relative cursor anchors", () => {
  const relative = Buffer.from([1, 2, 3, 4]).toString("base64");
  const valid = validateEnvelope(envelope("document.awareness", {
    documentId: "doc-1",
    state: {
      cursor: { line: 1, character: 2 },
      selection: { anchorLine: 1, anchorCharacter: 0, activeLine: 1, activeCharacter: 2 },
      relative: { cursor: relative, anchor: relative, active: relative }
    }
  }));
  assert.equal(valid.valid, true);
  const invalid = validateEnvelope(envelope("document.awareness", {
    documentId: "doc-1", state: { relative: { cursor: "!", anchor: relative, active: relative } }
  }));
  assert.equal(invalid.valid, false);
});
