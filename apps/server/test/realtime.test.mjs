import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { WebSocket } from "ws";
import { createCollaborationServer } from "../src/index.js";
import { attachRealtime } from "../src/realtime.js";
import {
  InMemorySessionRepository,
  InMemoryDocumentRepository
} from "../../../packages/persistence/src/index.js";

async function setup({
  repository = new InMemorySessionRepository(),
  documentRepository = new InMemoryDocumentRepository()
} = {}) {
  const server = createCollaborationServer({ repository });
  const realtime = attachRealtime(server, { repository, documentRepository });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const wsUrl = `ws://127.0.0.1:${address.port}/v1/realtime`;
  return {
    repository, server, realtime, baseUrl, wsUrl,
    async close() {
      realtime.close();
      for (const client of realtimeClients) client.terminate();
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      });
    }
  };
}
const realtimeClients = new Set();

function connect(url, token) {
  const socket = new WebSocket(url, { headers: { authorization: `Bearer ${token}` } });
  realtimeClients.add(socket);
  socket.once("close", () => realtimeClients.delete(socket));
  return socket;
}

async function createSession(baseUrl) {
  const response = await fetch(`${baseUrl}/v1/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ displayName: "Host" })
  });
  assert.equal(response.status, 201);
  return response.json();
}

test("authenticated websocket receives snapshot and presence join is session scoped", { timeout: 15000 }, async () => {
  const env = await setup();
  try {
    const host = await createSession(env.baseUrl);
    const ownerSocket = connect(env.wsUrl, host.accessToken);
    const ownerSnapshot = once(ownerSocket, "message");
    await once(ownerSocket, "open");
    const [snapshot] = await ownerSnapshot;
    const ownerSnapshotData = JSON.parse(snapshot.toString());
    assert.equal(ownerSnapshotData.type, "session.snapshot");
    assert.equal(ownerSnapshotData.participants[0].role, "owner");

    const join = await fetch(`${env.baseUrl}/v1/sessions/${host.sessionId}/join`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ displayName: "Guest", inviteToken: host.inviteToken })
    });
    assert.equal(join.status, 201);
    const guest = await join.json();
    const ownerPresence = once(ownerSocket, "message");
    const guestSocket = connect(env.wsUrl, guest.accessToken);
    const guestSnapshotPromise = once(guestSocket, "message");
    await once(guestSocket, "open");
    const [guestSnapshot] = await guestSnapshotPromise;
    const guestSnapshotData = JSON.parse(guestSnapshot.toString());
    assert.equal(guestSnapshotData.type, "session.snapshot");
    assert.equal(guestSnapshotData.participants.find((item) => item.displayName === "Guest").role, "viewer");

    const [presence] = await ownerPresence;
    const event = JSON.parse(presence.toString());
    assert.equal(event.type, "session.join");
    assert.equal(event.payload.displayName, "Guest");
    ownerSocket.close();
    guestSocket.close();
  } finally {
    await env.close();
  }
});

test("websocket upgrade rejects missing bearer credentials", { timeout: 10000 }, async () => {
  const env = await setup();
  try {
    const socket = new WebSocket(env.wsUrl);
    // The server rejects the HTTP upgrade while ws is still CONNECTING.
    // Register the expected socket error before awaiting the response event.
    socket.on("error", () => {});
    const [, response] = await once(socket, "unexpected-response");
    assert.equal(response.statusCode, 401);
  } finally {
    await env.close();
  }
});

import { createEnvelope } from "../../../packages/protocol/src/index.js";
import { createSharedDocument } from "../../../packages/documents/src/index.js";
import { DocumentTransferAssembler } from "../../../packages/protocol/src/document-transfer.js";


function nextMessage(socket, label = "unspecified message") {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      socket.off("message", onMessage);
      socket.off("close", onClose);
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for websocket message: ${label}.`));
    }, 3000);
    const onMessage = (data) => {
      cleanup();
      resolve(JSON.parse(data.toString()));
    };
    const onClose = (code, reason) => {
      cleanup();
      reject(new Error(`WebSocket closed before expected message (code ${code}): ${reason.toString()}`));
    };
    socket.once("message", onMessage);
    socket.once("close", onClose);
  });
}

function expectNoMessage(socket, durationMs = 150) {
  return new Promise((resolve, reject) => {
    const onMessage = (data) => {
      clearTimeout(timer);
      reject(new Error(`Unexpected websocket message: ${data.toString()}`));
    };
    const timer = setTimeout(() => {
      socket.off("message", onMessage);
      resolve();
    }, durationMs);
    socket.once("message", onMessage);
  });
}

function sendEnvelope(socket, type, payload, sessionId, senderId = "client") {
  socket.send(JSON.stringify(createEnvelope({ type, payload, sessionId, senderId })));
}

test("Yjs document sync is session-scoped and viewer writes are rejected", { timeout: 15000 }, async () => {
  const env = await setup();
  const source = createSharedDocument();
  try {
    const host = await createSession(env.baseUrl);
    const owner = connect(env.wsUrl, host.accessToken);
    const ownerSessionSnapshot = nextMessage(owner, "owner session snapshot");
    await once(owner, "open");
    await ownerSessionSnapshot;

    const join = await fetch(`${env.baseUrl}/v1/sessions/${host.sessionId}/join`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ displayName: "Viewer", inviteToken: host.inviteToken })
    });
    const guest = await join.json();
    const viewer = connect(env.wsUrl, guest.accessToken);
    const viewerSessionSnapshot = nextMessage(viewer, "viewer session snapshot");
    await once(viewer, "open");
    await viewerSessionSnapshot;

    const observer = connect(env.wsUrl, host.accessToken);
    const observerSessionSnapshot = nextMessage(observer, "observer session snapshot");
    await once(observer, "open");
    await observerSessionSnapshot;

    sendEnvelope(owner, "document.open", { documentId: "doc-main" }, host.sessionId);
    const ownerInitialSync = await nextMessage(owner, "owner document open response");
    assert.equal(ownerInitialSync.type, "document.sync.response");

    sendEnvelope(viewer, "document.open", { documentId: "doc-main" }, host.sessionId);
    const viewerInitialSync = await nextMessage(viewer, "viewer document open response");
    assert.equal(viewerInitialSync.type, "document.sync.response");

    source.getText().insert(0, "shared state");
    sendEnvelope(owner, "document.update", {
      documentId: "doc-main",
      updateBase64: Buffer.from(source.encodeState()).toString("base64"),
      clientSequence: 1
    }, host.sessionId);
    const forwarded = await nextMessage(viewer, "forwarded document update");
    assert.equal(forwarded.type, "document.update");
    await expectNoMessage(observer);
    const replica = createSharedDocument();
    try {
      replica.applyUpdate(new Uint8Array(Buffer.from(forwarded.payload.updateBase64, "base64")));
      assert.equal(replica.getText().toString(), "shared state");
    } finally {
      replica.destroy();
    }

    sendEnvelope(viewer, "document.update", {
      documentId: "doc-main", updateBase64: "AQ==", clientSequence: 1
    }, host.sessionId);
    const rejected = await nextMessage(viewer, "viewer read-only rejection");
    assert.equal(rejected.type, "protocol.error");
    assert.equal(rejected.payload.code, "READ_ONLY");

    owner.close();
    viewer.close();
    observer.close();
  } finally {
    source.destroy();
    await env.close();
  }
});

test("document updates are replayed after the realtime gateway restarts", { timeout: 15000 }, async () => {
  const sessionRepository = new InMemorySessionRepository();
  const documentRepository = new InMemoryDocumentRepository();
  let env = await setup({ repository: sessionRepository, documentRepository });
  const source = createSharedDocument();
  let host;

  try {
    host = await createSession(env.baseUrl);
    const owner = connect(env.wsUrl, host.accessToken);
    const ownerSessionSnapshot = nextMessage(owner, "restart test owner session snapshot");
    await once(owner, "open");
    await ownerSessionSnapshot;

    sendEnvelope(owner, "document.open", { documentId: "restart-doc" }, host.sessionId);
    const initial = await nextMessage(owner, "restart test initial document response");
    assert.equal(initial.type, "document.sync.response");

    source.getText().insert(0, "survives restart");
    sendEnvelope(owner, "document.update", {
      documentId: "restart-doc",
      updateBase64: Buffer.from(source.encodeState()).toString("base64"),
      clientSequence: 1
    }, host.sessionId);

    let persisted = [];
    for (let attempt = 0; attempt < 30; attempt += 1) {
      persisted = await documentRepository.getUpdates({
        sessionId: host.sessionId,
        documentId: "restart-doc"
      });
      if (persisted.length === 1) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(persisted.length, 1, "update must be committed before the gateway shuts down");

    const compactedState = createSharedDocument();
    try {
      for (const record of persisted) compactedState.applyUpdate(record.update);
      const compacted = await documentRepository.compactDocument({
        sessionId: host.sessionId,
        documentId: "restart-doc",
        snapshot: compactedState.encodeState(),
        throughSequence: persisted.at(-1).sequence
      });
      assert.equal(compacted.removedUpdates, 1);
      assert.deepEqual(await documentRepository.getUpdates({
        sessionId: host.sessionId,
        documentId: "restart-doc"
      }), []);
    } finally {
      compactedState.destroy();
    }
  } finally {
    await env.close();
  }

  try {
    env = await setup({ repository: sessionRepository, documentRepository });
    const reconnected = connect(env.wsUrl, host.accessToken);
    const reconnectSnapshot = nextMessage(reconnected, "reconnected session snapshot");
    await once(reconnected, "open");
    await reconnectSnapshot;

    sendEnvelope(reconnected, "document.open", { documentId: "restart-doc" }, host.sessionId);
    const restored = await nextMessage(reconnected, "restored snapshot response");
    assert.equal(restored.type, "document.sync.response");

    const replica = createSharedDocument();
    try {
      replica.applyUpdate(new Uint8Array(Buffer.from(restored.payload.updateBase64, "base64")));
      assert.equal(replica.getText().toString(), "survives restart");
    } finally {
      replica.destroy();
    }
  } finally {
    source.destroy();
    await env.close();
  }
});

test("failed durable append is not broadcast to document subscribers", { timeout: 15000 }, async () => {
  const backing = new InMemoryDocumentRepository();
  const documentRepository = {
    ensureDocument: (input) => backing.ensureDocument(input),
    getDocumentSnapshot: (input) => backing.getDocumentSnapshot(input),
    getUpdates: (input) => backing.getUpdates(input),
    compactDocument: (input) => backing.compactDocument(input),
    appendUpdate: async () => { throw new Error("database unavailable"); }
  };
  const env = await setup({ documentRepository });
  const source = createSharedDocument();
  try {
    const host = await createSession(env.baseUrl);
    const owner = connect(env.wsUrl, host.accessToken);
    const ownerSessionSnapshot = nextMessage(owner, "failed-append owner session snapshot");
    await once(owner, "open");
    await ownerSessionSnapshot;
    const secondConnection = connect(env.wsUrl, host.accessToken);
    const secondSessionSnapshot = nextMessage(secondConnection, "failed-append second session snapshot");
    await once(secondConnection, "open");
    await secondSessionSnapshot;

    sendEnvelope(owner, "document.open", { documentId: "fail-closed-doc" }, host.sessionId);
    assert.equal((await nextMessage(owner)).type, "document.sync.response");
    sendEnvelope(secondConnection, "document.open", { documentId: "fail-closed-doc" }, host.sessionId);
    assert.equal((await nextMessage(secondConnection)).type, "document.sync.response");

    source.getText().insert(0, "must not be broadcast");
    sendEnvelope(owner, "document.update", {
      documentId: "fail-closed-doc",
      updateBase64: Buffer.from(source.encodeState()).toString("base64"),
      clientSequence: 1
    }, host.sessionId);

    const error = await nextMessage(owner, "failed append protocol error");
    assert.equal(error.type, "protocol.error");
    assert.equal(error.payload.code, "DOCUMENT_OPERATION_FAILED");
    await expectNoMessage(secondConnection);
    assert.equal((await backing.getUpdates({
      sessionId: host.sessionId,
      documentId: "fail-closed-doc"
    })).length, 0);
    owner.close();
    secondConnection.close();
  } finally {
    source.destroy();
    await env.close();
  }
});


test("authenticated editor can transfer a large Yjs snapshot in bounded chunks", { timeout: 20000 }, async () => {
  const documentRepository = new InMemoryDocumentRepository();
  const env = await setup({ documentRepository });
  const source = createSharedDocument();
  try {
    const host = await createSession(env.baseUrl);
    const owner = connect(env.wsUrl, host.accessToken);
    const snapshotPromise = nextMessage(owner, "large transfer session snapshot");
    await once(owner, "open");
    await snapshotPromise;

    sendEnvelope(owner, "document.open", { documentId: "large-transfer-doc" }, host.sessionId);
    assert.equal((await nextMessage(owner, "large transfer initial open")).type, "document.sync.response");

    const content = Array.from({ length: 100_000 }, (_, index) => String.fromCharCode(33 + (index % 80))).join("");
    source.getText().insert(0, content);
    const bytes = Buffer.from(source.encodeState());
    assert.ok(bytes.byteLength > 64 * 1024);
    const chunkSize = 48 * 1024;
    const transferId = "2e9d8b90-4b3f-4d7b-9e9f-4f8f5e2c7a11";
    sendEnvelope(owner, "document.transfer.start", {
      documentId: "large-transfer-doc", transferId, totalBytes: bytes.byteLength,
      chunkSize, sha256: createHash("sha256").update(bytes).digest("hex")
    }, host.sessionId);
    for (let offset = 0, chunkIndex = 0; offset < bytes.byteLength; offset += chunkSize, chunkIndex += 1) {
      sendEnvelope(owner, "document.transfer.chunk", {
        documentId: "large-transfer-doc", transferId, chunkIndex,
        dataBase64: bytes.subarray(offset, Math.min(offset + chunkSize, bytes.byteLength)).toString("base64")
      }, host.sessionId);
    }
    sendEnvelope(owner, "document.transfer.complete", {
      documentId: "large-transfer-doc", transferId
    }, host.sessionId);

    let stored = null;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      stored = await documentRepository.getDocumentSnapshot({
        sessionId: host.sessionId, documentId: "large-transfer-doc"
      });
      if (stored?.snapshot?.byteLength > 64 * 1024) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(stored?.snapshot?.byteLength > 64 * 1024, "large merged snapshot must be durably compacted");
    const restored = createSharedDocument();
    try {
      restored.applySnapshot(stored.snapshot);
      assert.equal(restored.getText().toString(), content);
    } finally {
      restored.destroy();
    }
    owner.close();
  } finally {
    source.destroy();
    await env.close();
  }
});


test("large document.open response is streamed as verified outbound chunks", { timeout: 25000 }, async () => {
  const documentRepository = new InMemoryDocumentRepository();
  const env = await setup({ documentRepository });
  const source = createSharedDocument();
  const assembler = new DocumentTransferAssembler();
  try {
    const host = await createSession(env.baseUrl);
    const writer = connect(env.wsUrl, host.accessToken);
    const writerSnapshot = nextMessage(writer, "outbound transfer writer session snapshot");
    await once(writer, "open");
    await writerSnapshot;

    sendEnvelope(writer, "document.open", { documentId: "outbound-large-doc" }, host.sessionId);
    assert.equal((await nextMessage(writer, "writer initial sync")).type, "document.sync.response");

    const content = "large-outbound-document-".repeat(5000);
    source.getText().insert(0, content);
    const bytes = Buffer.from(source.encodeState());
    assert.ok(bytes.byteLength > 64 * 1024);
    const chunkSize = 48 * 1024;
    const transferId = "4d9b8f20-4b3f-4d7b-9e9f-4f8f5e2c7a12";
    sendEnvelope(writer, "document.transfer.start", {
      documentId: "outbound-large-doc", transferId, totalBytes: bytes.byteLength,
      chunkSize, sha256: createHash("sha256").update(bytes).digest("hex")
    }, host.sessionId);
    for (let offset = 0, chunkIndex = 0; offset < bytes.byteLength; offset += chunkSize, chunkIndex += 1) {
      sendEnvelope(writer, "document.transfer.chunk", {
        documentId: "outbound-large-doc", transferId, chunkIndex,
        dataBase64: bytes.subarray(offset, Math.min(offset + chunkSize, bytes.byteLength)).toString("base64")
      }, host.sessionId);
    }
    sendEnvelope(writer, "document.transfer.complete", {
      documentId: "outbound-large-doc", transferId
    }, host.sessionId);

    let stored = null;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      stored = await documentRepository.getDocumentSnapshot({
        sessionId: host.sessionId, documentId: "outbound-large-doc"
      });
      if (stored?.snapshot?.byteLength > 64 * 1024) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(stored?.snapshot?.byteLength > 64 * 1024);

    const reader = connect(env.wsUrl, host.accessToken);
    const queuedMessages = [];
    const messageWaiters = [];
    reader.on("message", (raw) => {
      const message = JSON.parse(raw.toString());
      const waiter = messageWaiters.shift();
      if (waiter) waiter(message);
      else queuedMessages.push(message);
    });
    const receive = () => queuedMessages.length
      ? Promise.resolve(queuedMessages.shift())
      : new Promise((resolve) => messageWaiters.push(resolve));
    await once(reader, "open");
    assert.equal((await receive()).type, "session.snapshot");
    sendEnvelope(reader, "document.open", { documentId: "outbound-large-doc" }, host.sessionId);

    const start = await receive();
    assert.equal(start.type, "document.transfer.start");
    assembler.start(start.payload);
    let complete;
    while (true) {
      const message = await receive();
      if (message.type === "document.transfer.chunk") {
        assembler.addChunk(message.payload);
        continue;
      }
      complete = message;
      break;
    }
    assert.equal(complete.type, "document.transfer.complete");
    const received = assembler.complete(complete.payload);
    const restored = createSharedDocument();
    try {
      restored.applySnapshot(received);
      assert.equal(restored.getText().toString(), content);
    } finally {
      restored.destroy();
    }
    writer.close();
    reader.close();
  } finally {
    assembler.close();
    source.destroy();
    await env.close();
  }
});


test("large inbound document updates are fanned out to existing document subscribers", { timeout: 25000 }, async () => {
  const documentRepository = new InMemoryDocumentRepository();
  const env = await setup({ documentRepository });
  const source = createSharedDocument();
  const assembler = new DocumentTransferAssembler();
  try {
    const host = await createSession(env.baseUrl);
    const writer = connect(env.wsUrl, host.accessToken);
    const writerSnapshot = nextMessage(writer, "large fanout writer session snapshot");
    await once(writer, "open");
    await writerSnapshot;
    const reader = connect(env.wsUrl, host.accessToken);
    const readerSnapshot = nextMessage(reader, "large fanout reader session snapshot");
    await once(reader, "open");
    await readerSnapshot;

    sendEnvelope(writer, "document.open", { documentId: "large-fanout-doc" }, host.sessionId);
    assert.equal((await nextMessage(writer, "large fanout writer open")).type, "document.sync.response");
    sendEnvelope(reader, "document.open", { documentId: "large-fanout-doc" }, host.sessionId);
    assert.equal((await nextMessage(reader, "large fanout reader open")).type, "document.sync.response");

    const queued = [];
    const waiters = [];
    reader.on("message", (raw) => {
      const event = JSON.parse(raw.toString());
      const waiter = waiters.shift();
      if (waiter) waiter(event);
      else queued.push(event);
    });
    const receive = () => queued.length
      ? Promise.resolve(queued.shift())
      : new Promise((resolve) => waiters.push(resolve));

    const content = "fanout large shared text ".repeat(5000);
    source.getText().insert(0, content);
    const bytes = Buffer.from(source.encodeState());
    assert.ok(bytes.byteLength > 64 * 1024);
    const chunkSize = 48 * 1024;
    const transferId = "5e9d8b90-4b3f-4d7b-9e9f-4f8f5e2c7a13";
    sendEnvelope(writer, "document.transfer.start", {
      documentId: "large-fanout-doc", transferId, totalBytes: bytes.byteLength,
      chunkSize, sha256: createHash("sha256").update(bytes).digest("hex")
    }, host.sessionId);
    for (let offset = 0, chunkIndex = 0; offset < bytes.byteLength; offset += chunkSize, chunkIndex += 1) {
      sendEnvelope(writer, "document.transfer.chunk", {
        documentId: "large-fanout-doc", transferId, chunkIndex,
        dataBase64: bytes.subarray(offset, Math.min(offset + chunkSize, bytes.byteLength)).toString("base64")
      }, host.sessionId);
    }
    sendEnvelope(writer, "document.transfer.complete", {
      documentId: "large-fanout-doc", transferId
    }, host.sessionId);

    const start = await receive();
    assert.equal(start.type, "document.transfer.start");
    assembler.start(start.payload);
    let complete;
    while (true) {
      const event = await receive();
      if (event.type === "document.transfer.chunk") {
        assembler.addChunk(event.payload);
        continue;
      }
      complete = event;
      break;
    }
    assert.equal(complete.type, "document.transfer.complete");
    const update = assembler.complete(complete.payload);
    const replica = createSharedDocument();
    try {
      replica.applySnapshot(update);
      assert.equal(replica.getText().toString(), content);
    } finally {
      replica.destroy();
    }
    writer.close();
    reader.close();
  } finally {
    assembler.close();
    source.destroy();
    await env.close();
  }
});
