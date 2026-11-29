import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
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
import { DocumentTransferAssembler, MAX_CHUNK_BYTES } from "../../../packages/protocol/src/document-transfer.js";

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


test("large document updates are reassembled, persisted, and relayed in bounded chunks", { timeout: 20000 }, async () => {
  const documentRepository = new InMemoryDocumentRepository();
  const env = await setup({ documentRepository });
  const source = createSharedDocument();
  const replica = createSharedDocument();
  const receiverAssembler = new DocumentTransferAssembler();
  try {
    const host = await createSession(env.baseUrl);
    const sender = connect(env.wsUrl, host.accessToken);
    const senderSnapshot = nextMessage(sender, "chunk sender session snapshot");
    await once(sender, "open");
    await senderSnapshot;
    const receiver = connect(env.wsUrl, host.accessToken);
    const receiverSnapshot = nextMessage(receiver, "chunk receiver session snapshot");
    await once(receiver, "open");
    await receiverSnapshot;

    sendEnvelope(sender, "document.open", { documentId: "large-doc" }, host.sessionId);
    assert.equal((await nextMessage(sender, "sender opens large doc")).type, "document.sync.response");
    sendEnvelope(receiver, "document.open", { documentId: "large-doc" }, host.sessionId);
    assert.equal((await nextMessage(receiver, "receiver opens large doc")).type, "document.sync.response");

    source.getText().insert(0, "x".repeat(100 * 1024));
    const update = source.encodeState();
    assert.ok(update.byteLength > 64 * 1024);
    const transferId = randomUUID();
    const chunkSize = MAX_CHUNK_BYTES;
    const totalChunks = Math.ceil(update.byteLength / chunkSize);
    const sha256 = createHash("sha256").update(update).digest("hex");

    sendEnvelope(sender, "document.transfer.start", {
      documentId: "large-doc", transferId, totalBytes: update.byteLength, chunkSize, sha256
    }, host.sessionId);
    for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex += 1) {
      const chunk = update.subarray(chunkIndex * chunkSize, Math.min(update.byteLength, (chunkIndex + 1) * chunkSize));
      sendEnvelope(sender, "document.transfer.chunk", {
        documentId: "large-doc", transferId, chunkIndex, dataBase64: Buffer.from(chunk).toString("base64")
      }, host.sessionId);
    }

    assert.equal((await documentRepository.getUpdates({ sessionId: host.sessionId, documentId: "large-doc" })).length, 0,
      "incomplete transfer must not be persisted");

    const transferStart = nextMessage(receiver, "relayed transfer start");
    sendEnvelope(sender, "document.transfer.complete", { documentId: "large-doc", transferId }, host.sessionId);
    const startMessage = await transferStart;
    assert.equal(startMessage.type, "document.transfer.start");
    receiverAssembler.start(startMessage.payload);

    for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex += 1) {
      const chunkMessage = await nextMessage(receiver, `relayed chunk ${chunkIndex}`);
      assert.equal(chunkMessage.type, "document.transfer.chunk");
      receiverAssembler.addChunk(chunkMessage.payload);
    }
    const completeMessage = await nextMessage(receiver, "relayed transfer complete");
    assert.equal(completeMessage.type, "document.transfer.complete");
    const received = receiverAssembler.complete(completeMessage.payload);
    replica.applyTransferUpdate(received);
    assert.equal(replica.getText().toString(), "x".repeat(100 * 1024));

    const persisted = await documentRepository.getUpdates({ sessionId: host.sessionId, documentId: "large-doc" });
    assert.equal(persisted.length, 1);
    assert.equal(persisted[0].update.byteLength, update.byteLength);
    sender.close();
    receiver.close();
  } finally {
    receiverAssembler.close();
    source.destroy();
    replica.destroy();
    await env.close();
  }
});

test("viewer cannot start a chunked document write and unopened documents cannot receive chunks", { timeout: 15000 }, async () => {
  const env = await setup();
  try {
    const host = await createSession(env.baseUrl);
    const viewerJoin = await fetch(`${env.baseUrl}/v1/sessions/${host.sessionId}/join`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ displayName: "Read only", inviteToken: host.inviteToken })
    });
    const viewerIdentity = await viewerJoin.json();
    const viewer = connect(env.wsUrl, viewerIdentity.accessToken);
    const viewerSnapshot = nextMessage(viewer, "viewer chunk session snapshot");
    await once(viewer, "open");
    await viewerSnapshot;

    const transferId = randomUUID();
    sendEnvelope(viewer, "document.open", { documentId: "read-only-doc" }, host.sessionId);
    assert.equal((await nextMessage(viewer, "viewer opens read-only doc")).type, "document.sync.response");
    sendEnvelope(viewer, "document.transfer.start", {
      documentId: "read-only-doc", transferId, totalBytes: 1, chunkSize: 1, sha256: createHash("sha256").update(Buffer.from([1])).digest("hex")
    }, host.sessionId);
    const denied = await nextMessage(viewer, "viewer transfer denied");
    assert.equal(denied.type, "protocol.error");
    assert.equal(denied.payload.code, "READ_ONLY");

    sendEnvelope(viewer, "document.transfer.chunk", {
      documentId: "not-open", transferId, chunkIndex: 0, dataBase64: "AQ=="
    }, host.sessionId);
    const unopened = await nextMessage(viewer, "unopened document transfer denied");
    assert.equal(unopened.type, "protocol.error");
    assert.equal(unopened.payload.code, "DOCUMENT_NOT_OPEN");
    viewer.close();
  } finally {
    await env.close();
  }
});
