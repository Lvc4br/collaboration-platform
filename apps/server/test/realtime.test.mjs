import test from "node:test";
import { createHash, randomUUID } from "node:crypto";
import assert from "node:assert/strict";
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

function createMessageQueue(socket) {
  const buffered = [];
  const waiters = [];
  socket.on("message", (data) => {
    const message = JSON.parse(data.toString());
    const index = waiters.findIndex((waiter) => waiter.type === message.type);
    if (index >= 0) {
      const [waiter] = waiters.splice(index, 1);
      clearTimeout(waiter.timer);
      waiter.resolve(message);
    } else {
      buffered.push(message);
    }
  });
  socket.on("close", (code, reason) => {
    for (const waiter of waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(`WebSocket closed before ${waiter.type} (code ${code}): ${reason.toString()}`));
    }
  });
  return {
    next(type) {
      const index = buffered.findIndex((message) => message.type === type);
      if (index >= 0) return Promise.resolve(buffered.splice(index, 1)[0]);
      return new Promise((resolve, reject) => {
        const waiter = { type, resolve, reject, timer: null };
        waiter.timer = setTimeout(() => {
          const position = waiters.indexOf(waiter);
          if (position >= 0) waiters.splice(position, 1);
          reject(new Error(`Timed out waiting for queued websocket message type: ${type}.`));
        }, 5000);
        waiters.push(waiter);
      });
    }
  };
}

function nextMessageType(socket, type, label = type) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      socket.off("message", onMessage);
      socket.off("close", onClose);
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for websocket message type: ${label}.`));
    }, 5000);
    const onMessage = (data) => {
      const message = JSON.parse(data.toString());
      if (message.type !== type) return;
      cleanup();
      resolve(message);
    };
    const onClose = (code, reason) => {
      cleanup();
      reject(new Error(`WebSocket closed before expected message (code ${code}): ${reason.toString()}`));
    };
    socket.on("message", onMessage);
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
    storeSnapshot: (input) => backing.storeSnapshot(input),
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


test("chunked Yjs updates are permission-checked, persisted as snapshots, and relayed in bounded chunks", { timeout: 20000 }, async () => {
  const documentRepository = new InMemoryDocumentRepository();
  const env = await setup({ documentRepository });
  const source = createSharedDocument();
  try {
    const host = await createSession(env.baseUrl);
    const owner = connect(env.wsUrl, host.accessToken);
    const ownerSnapshot = nextMessage(owner, "chunk transfer owner snapshot");
    await once(owner, "open");
    await ownerSnapshot;

    const join = await fetch(`${env.baseUrl}/v1/sessions/${host.sessionId}/join`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ displayName: "Read only", inviteToken: host.inviteToken })
    });
    const viewerIdentity = await join.json();
    const viewer = connect(env.wsUrl, viewerIdentity.accessToken);
    const viewerSnapshot = nextMessage(viewer, "chunk transfer viewer snapshot");
    await once(viewer, "open");
    await viewerSnapshot;

    const observer = connect(env.wsUrl, host.accessToken);
    const observerSnapshot = nextMessage(observer, "chunk transfer observer snapshot");
    await once(observer, "open");
    await observerSnapshot;

    for (const socket of [owner, viewer, observer]) {
      sendEnvelope(socket, "document.open", { documentId: "large-doc" }, host.sessionId);
      assert.equal((await nextMessage(socket, "large document open")).type, "document.sync.response");
    }

    source.getText().insert(0, "large collaborative payload ".repeat(5000));
    const update = Buffer.from(source.encodeState());
    assert.ok(update.byteLength > 64 * 1024);
    const outboundStartPromise = nextMessage(observer, "outbound transfer start");
    const outboundCompletePromise = nextMessageType(observer, "document.transfer.complete", "outbound transfer complete");
    const ownerTransferErrorPromise = nextMessage(owner, "owner transfer error");
    const transferId = randomUUID();
    const chunkSize = 48 * 1024;
    sendEnvelope(owner, "document.transfer.start", {
      documentId: "large-doc", transferId, totalBytes: update.byteLength,
      chunkSize, sha256: createHash("sha256").update(update).digest("hex")
    }, host.sessionId);
    const totalChunks = Math.ceil(update.byteLength / chunkSize);
    for (let index = 0; index < totalChunks; index += 1) {
      const chunk = update.subarray(index * chunkSize, (index + 1) * chunkSize);
      sendEnvelope(owner, "document.transfer.chunk", {
        documentId: "large-doc", transferId, chunkIndex: index, dataBase64: chunk.toString("base64")
      }, host.sessionId);
    }
    sendEnvelope(owner, "document.transfer.complete", { documentId: "large-doc", transferId }, host.sessionId);

    const outcome = await Promise.race([
      outboundStartPromise.then((value) => ({ kind: "outbound", value })),
      ownerTransferErrorPromise.then((value) => ({ kind: "error", value }))
    ]);
    assert.equal(outcome.kind, "outbound", JSON.stringify(outcome.value));
    const start = outcome.value;
    assert.equal(start.type, "document.transfer.start");
    const received = Buffer.alloc(start.payload.totalBytes);
    const chunkCount = Math.ceil(start.payload.totalBytes / start.payload.chunkSize);
    for (let index = 0; index < chunkCount; index += 1) {
      const chunkMessage = await nextMessage(observer, "outbound transfer chunk");
      assert.equal(chunkMessage.type, "document.transfer.chunk");
      const chunk = Buffer.from(chunkMessage.payload.dataBase64, "base64");
      chunk.copy(received, chunkMessage.payload.chunkIndex * start.payload.chunkSize);
    }
    const complete = await outboundCompletePromise;
    assert.equal(complete.type, "document.transfer.complete");
    assert.equal(createHash("sha256").update(received).digest("hex"), start.payload.sha256);

    const stored = await documentRepository.getDocumentSnapshot({
      sessionId: host.sessionId, documentId: "large-doc"
    });
    assert.ok(stored.snapshot.byteLength > 64 * 1024);
    assert.deepEqual(await documentRepository.getUpdates({
      sessionId: host.sessionId, documentId: "large-doc"
    }), []);

    const replica = createSharedDocument();
    try {
      replica.applySnapshot(received);
      assert.equal(replica.getText().toString(), source.getText().toString());
    } finally {
      replica.destroy();
    }

    const forbiddenTransferId = randomUUID();
    sendEnvelope(viewer, "document.transfer.start", {
      documentId: "large-doc", transferId: forbiddenTransferId,
      totalBytes: 1, chunkSize: 1, sha256: createHash("sha256").update(Buffer.from([1])).digest("hex")
    }, host.sessionId);
    const denied = await nextMessage(viewer, "viewer chunk transfer denial");
    assert.equal(denied.type, "protocol.error");
    assert.equal(denied.payload.code, "READ_ONLY");

    owner.close();
    viewer.close();
    observer.close();
  } finally {
    source.destroy();
    await env.close();
  }
});


test("large documents use chunked initial open and incremental sync responses", { timeout: 30000 }, async () => {
  const documentRepository = new InMemoryDocumentRepository();
  const env = await setup({ documentRepository });
  const source = createSharedDocument();
  const empty = createSharedDocument();
  try {
    const host = await createSession(env.baseUrl);
    const owner = connect(env.wsUrl, host.accessToken);
    const ownerSnapshot = nextMessage(owner, "large sync owner session snapshot");
    await once(owner, "open");
    await ownerSnapshot;
    sendEnvelope(owner, "document.open", { documentId: "initial-large-sync" }, host.sessionId);
    assert.equal((await nextMessage(owner, "owner small initial sync")).type, "document.sync.response");

    source.getText().insert(0, "large initial document state ".repeat(5000));
    const update = Buffer.from(source.encodeState());
    const transferId = randomUUID();
    const chunkSize = 48 * 1024;
    sendEnvelope(owner, "document.transfer.start", {
      documentId: "initial-large-sync", transferId, totalBytes: update.byteLength, chunkSize,
      sha256: createHash("sha256").update(update).digest("hex")
    }, host.sessionId);
    for (let index = 0; index < Math.ceil(update.byteLength / chunkSize); index += 1) {
      const chunk = update.subarray(index * chunkSize, (index + 1) * chunkSize);
      sendEnvelope(owner, "document.transfer.chunk", {
        documentId: "initial-large-sync", transferId, chunkIndex: index, dataBase64: chunk.toString("base64")
      }, host.sessionId);
    }
    sendEnvelope(owner, "document.transfer.complete", { documentId: "initial-large-sync", transferId }, host.sessionId);

    let persisted = null;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      persisted = await documentRepository.getDocumentSnapshot({
        sessionId: host.sessionId, documentId: "initial-large-sync"
      });
      if (persisted?.snapshot?.byteLength > 64 * 1024) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(persisted?.snapshot?.byteLength > 64 * 1024, "large document must be durably stored");

    const join = await fetch(`${env.baseUrl}/v1/sessions/${host.sessionId}/join`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ displayName: "Late joiner", inviteToken: host.inviteToken })
    });
    const guest = await join.json();
    const viewer = connect(env.wsUrl, guest.accessToken);
    const viewerSnapshot = nextMessage(viewer, "late joiner session snapshot");
    await once(viewer, "open");
    await viewerSnapshot;
    const queue = createMessageQueue(viewer);

    sendEnvelope(viewer, "document.open", { documentId: "initial-large-sync" }, host.sessionId);
    const openStart = await queue.next("document.transfer.start");
    assert.equal(typeof openStart.payload.syncStateVectorBase64, "string");
    const openBytes = Buffer.alloc(openStart.payload.totalBytes);
    for (let index = 0; index < Math.ceil(openStart.payload.totalBytes / openStart.payload.chunkSize); index += 1) {
      const chunkMessage = await queue.next("document.transfer.chunk");
      Buffer.from(chunkMessage.payload.dataBase64, "base64")
        .copy(openBytes, chunkMessage.payload.chunkIndex * openStart.payload.chunkSize);
    }
    const openComplete = await queue.next("document.transfer.complete");
    assert.equal(openComplete.payload.transferId, openStart.payload.transferId);
    assert.equal(createHash("sha256").update(openBytes).digest("hex"), openStart.payload.sha256);

    const replica = createSharedDocument();
    try {
      replica.applySnapshot(openBytes);
      assert.equal(replica.getText().toString(), source.getText().toString());

      sendEnvelope(viewer, "document.sync.request", {
        documentId: "initial-large-sync",
        stateVectorBase64: Buffer.from(empty.encodeStateVector()).toString("base64")
      }, host.sessionId);
      const syncStart = await queue.next("document.transfer.start");
      assert.equal(typeof syncStart.payload.syncStateVectorBase64, "string");
      const syncBytes = Buffer.alloc(syncStart.payload.totalBytes);
      for (let index = 0; index < Math.ceil(syncStart.payload.totalBytes / syncStart.payload.chunkSize); index += 1) {
        const chunkMessage = await queue.next("document.transfer.chunk");
        Buffer.from(chunkMessage.payload.dataBase64, "base64")
          .copy(syncBytes, chunkMessage.payload.chunkIndex * syncStart.payload.chunkSize);
      }
      const syncComplete = await queue.next("document.transfer.complete");
      assert.equal(syncComplete.payload.transferId, syncStart.payload.transferId);
      assert.equal(createHash("sha256").update(syncBytes).digest("hex"), syncStart.payload.sha256);
      const synced = createSharedDocument();
      try {
        synced.applySnapshot(syncBytes);
        assert.equal(synced.getText().toString(), source.getText().toString());
      } finally {
        synced.destroy();
      }
    } finally {
      replica.destroy();
    }
    owner.close();
    viewer.close();
  } finally {
    source.destroy();
    empty.destroy();
    await env.close();
  }
});


test("document awareness is document-scoped, replayed to late subscribers, and cleared on close", { timeout: 20000 }, async () => {
  const env = await setup();
  try {
    const host = await createSession(env.baseUrl);
    const owner = connect(env.wsUrl, host.accessToken);
    const ownerSnapshot = nextMessage(owner, "awareness owner session snapshot");
    await once(owner, "open");
    await ownerSnapshot;

    async function joinViewer(name) {
      const response = await fetch(`${env.baseUrl}/v1/sessions/${host.sessionId}/join`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ displayName: name, inviteToken: host.inviteToken })
      });
      const identity = await response.json();
      const socket = connect(env.wsUrl, identity.accessToken);
      const snapshot = nextMessage(socket, name + " session snapshot");
      await once(socket, "open");
      await snapshot;
      return socket;
    }

    const viewer = await joinViewer("Viewer One");
    for (const socket of [owner, viewer]) {
      sendEnvelope(socket, "document.open", { documentId: "awareness-doc" }, host.sessionId);
      assert.equal((await nextMessage(socket, "awareness document open")).type, "document.sync.response");
    }

    const remoteState = {
      active: true,
      cursor: { line: 4, character: 9 },
      selection: { anchorLine: 3, anchorCharacter: 2, activeLine: 4, activeCharacter: 9 }
    };
    const forwardedPromise = nextMessage(viewer, "forwarded cursor awareness");
    sendEnvelope(owner, "document.awareness", {
      documentId: "awareness-doc", state: remoteState
    }, host.sessionId);
    const forwarded = await forwardedPromise;
    assert.equal(forwarded.type, "document.awareness");
    assert.deepEqual(forwarded.payload.state, remoteState);
    assert.equal(forwarded.payload.displayName, "Host");

    const lateViewer = await joinViewer("Viewer Two");
    sendEnvelope(lateViewer, "document.open", { documentId: "awareness-doc" }, host.sessionId);
    assert.equal((await nextMessage(lateViewer, "late viewer document sync")).type, "document.sync.response");
    const replayed = await nextMessage(lateViewer, "late viewer awareness snapshot");
    assert.equal(replayed.type, "document.awareness");
    assert.equal(replayed.senderId, host.participantId);
    assert.deepEqual(replayed.payload.state, remoteState);

    const clearedPromise = nextMessageType(viewer, "document.awareness", "awareness cleared on close");
    sendEnvelope(owner, "document.close", { documentId: "awareness-doc" }, host.sessionId);
    const cleared = await clearedPromise;
    assert.equal(cleared.type, "document.awareness");
    assert.equal(cleared.payload.state.active, false);

    owner.close();
    viewer.close();
    lateViewer.close();
  } finally {
    await env.close();
  }
});
