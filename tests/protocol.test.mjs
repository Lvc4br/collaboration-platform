import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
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


const requestId = "123e4567-e89b-42d3-a456-426614174000";
const grantId = "223e4567-e89b-42d3-a456-426614174000";
const terminalId = "terminal-1";

test("validates shared-terminal request, grant, and denial envelopes", () => {
  const request = createEnvelope({
    ...validInput,
    type: "terminal.request",
    payload: { requestId, requestedActions: ["input", "readOutput"], requestedTtlMs: 900_000 }
  });
  const grant = createEnvelope({
    ...validInput,
    type: "terminal.grant",
    senderId: "owner-1",
    payload: {
      requestId, terminalId, grantId, recipientParticipantId: "editor-1",
      actions: ["input", "readOutput"], expiresAt: "2026-11-29T12:15:00.000Z"
    }
  });
  const deny = createEnvelope({
    ...validInput,
    type: "terminal.deny",
    senderId: "owner-1",
    payload: { requestId, recipientParticipantId: "editor-1", reasonCode: "host-denied" }
  });
  assert.equal(validateEnvelope(request).valid, true);
  assert.equal(validateEnvelope(grant).valid, true);
  assert.equal(validateEnvelope(deny).valid, true);
});

test("validates bounded terminal input/output, resize, close, and exit messages", () => {
  const input = createEnvelope({
    ...validInput,
    type: "terminal.input",
    payload: { terminalId, grantId, dataBase64: Buffer.from("npm test\r").toString("base64") }
  });
  const output = createEnvelope({
    ...validInput,
    type: "terminal.output",
    senderId: "owner-1",
    payload: {
      terminalId, recipientParticipantId: "editor-1", sequence: 0,
      dataBase64: Buffer.from("tests passed\r\n").toString("base64")
    }
  });
  const resize = createEnvelope({
    ...validInput,
    type: "terminal.resize",
    payload: { terminalId, grantId, cols: 120, rows: 40 }
  });
  const close = createEnvelope({
    ...validInput,
    type: "terminal.close",
    senderId: "owner-1",
    payload: { terminalId, grantId, recipientParticipantId: "editor-1", reasonCode: "host-closed" }
  });
  const exit = createEnvelope({
    ...validInput,
    type: "terminal.exit",
    senderId: "owner-1",
    payload: { terminalId, recipientParticipantId: "editor-1", exitCode: 0 }
  });
  for (const envelope of [input, output, resize, close, exit]) {
    assert.equal(validateEnvelope(envelope).valid, true);
  }
});

test("rejects terminal messages with oversized payloads or unknown fields", () => {
  const oversizedInput = validateEnvelope({
    ...createEnvelope({
      ...validInput,
      type: "terminal.input",
      payload: { terminalId, grantId, dataBase64: Buffer.from("x").toString("base64") }
    }),
    payload: { terminalId, grantId, dataBase64: Buffer.from("x".repeat(5 * 1024)).toString("base64") }
  });
  const unknownField = validateEnvelope({
    ...createEnvelope({
      ...validInput,
      type: "terminal.request",
      payload: { requestId, requestedActions: ["input"], requestedTtlMs: 60_000 }
    }),
    payload: { requestId, requestedActions: ["input"], requestedTtlMs: 60_000, localConsent: true }
  });
  assert.equal(oversizedInput.valid, false);
  assert.equal(unknownField.valid, false);
});

test("rejects invalid terminal grants, dimensions, and recipient identities", () => {
  const invalidGrant = validateEnvelope({
    ...createEnvelope({
      ...validInput,
      type: "terminal.grant",
      payload: {
        requestId, terminalId, grantId, recipientParticipantId: "editor-1",
        actions: ["input"], expiresAt: "2026-11-29T12:15:00.000Z"
      }
    }),
    payload: {
      requestId, terminalId, grantId, recipientParticipantId: "editor-1",
      actions: ["execute"], expiresAt: "2026-11-29T12:15:00.000Z"
    }
  });
  const invalidResize = validateEnvelope({
    ...createEnvelope({
      ...validInput,
      type: "terminal.resize",
      payload: { terminalId, grantId, cols: 120, rows: 40 }
    }),
    payload: { terminalId, grantId, cols: 0, rows: 40 }
  });
  const invalidOutput = validateEnvelope({
    ...createEnvelope({
      ...validInput,
      type: "terminal.output",
      payload: {
        terminalId, recipientParticipantId: "editor-1", sequence: 1,
        dataBase64: Buffer.from("x").toString("base64")
      }
    }),
    payload: {
      terminalId, recipientParticipantId: "bad participant", sequence: 1,
      dataBase64: Buffer.from("x").toString("base64")
    }
  });
  assert.equal(invalidGrant.valid, false);
  assert.equal(invalidResize.valid, false);
  assert.equal(invalidOutput.valid, false);
});


test("protocol errors may carry a validated transfer ID for immediate retry settlement", () => {
  const legacy = createEnvelope({ ...validInput, type: "protocol.error", senderId: "server",
    payload: { code: "DOCUMENT_OPERATION_FAILED", message: "Temporary persistence failure." } });
  const correlatedTransfer = createEnvelope({ ...validInput, type: "protocol.error", senderId: "server",
    payload: { code: "DOCUMENT_OPERATION_FAILED", message: "Temporary persistence failure.",
      transferId: requestId } });
  const correlatedUpdate = createEnvelope({ ...validInput, type: "protocol.error", senderId: "server",
    payload: { code: "DOCUMENT_OPERATION_FAILED", message: "Temporary persistence failure.",
      operationId: requestId } });
  assert.equal(validateEnvelope(legacy).valid, true);
  assert.equal(validateEnvelope(correlatedTransfer).valid, true);
  assert.equal(validateEnvelope(correlatedUpdate).valid, true);
  assert.equal(validateEnvelope({ ...correlatedTransfer, payload: { ...correlatedTransfer.payload, transferId: "not-a-uuid" } }).valid, false);
  assert.equal(validateEnvelope({ ...correlatedTransfer, payload: { ...correlatedTransfer.payload, debug: "unexpected" } }).valid, false);
  assert.equal(validateEnvelope({ ...correlatedTransfer, payload: { ...correlatedTransfer.payload, operationId: requestId } }).valid, false);
});


test("public TypeScript declarations cover runtime message families and optional envelope metadata", async () => {
  const declarations = await readFile(new URL("../packages/protocol/src/index.d.ts", import.meta.url), "utf8");
  for (const typeName of [
    "document.sync.request", "document.sync.response", "document.update.ack",
    "document.update.rejected", "document.transfer.ack", "terminal.request",
    "terminal.grant", "RealtimeSessionSnapshot", "RealtimeServerMessage", "ProtocolErrorPayload"
  ]) {
    assert.ok(declarations.includes(typeName), `TypeScript declarations are missing ${typeName}.`);
  }
  assert.match(declarations, /messageId\?: string;[\s\S]*sentAt\?: string/);
  assert.match(declarations, /transferId: TransferId/);
  assert.match(declarations, /operationId: TransferId/);
  assert.doesNotMatch(declarations, /documentUri: string;\s*updateBase64/);
});
