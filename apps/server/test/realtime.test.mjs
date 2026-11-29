import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { WebSocket } from "ws";
import { createCollaborationServer } from "../src/index.js";
import { attachRealtime } from "../src/realtime.js";
import { InMemorySessionRepository } from "../../../packages/persistence/src/index.js";

async function setup() {
  const repository = new InMemorySessionRepository();
  const server = createCollaborationServer({ repository });
  const realtime = attachRealtime(server, { repository });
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
    const [, response] = await once(socket, "unexpected-response");
    assert.equal(response.statusCode, 401);
    socket.terminate();
  } finally {
    await env.close();
  }
});

import { createEnvelope } from "../../../packages/protocol/src/index.js";
import { createSharedDocument } from "../../../packages/documents/src/index.js";

function nextMessage(socket) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off("message", onMessage);
      reject(new Error("Timed out waiting for websocket message."));
    }, 3000);
    const onMessage = (data) => {
      clearTimeout(timer);
      resolve(JSON.parse(data.toString()));
    };
    socket.once("message", onMessage);
  });
}

function sendEnvelope(socket, type, payload, sessionId, senderId = "client") {
  socket.send(JSON.stringify(createEnvelope({ type, payload, sessionId, senderId })));
}

async function assertNoMessage(socket, durationMs = 150) {
  let received = false;
  const onMessage = () => { received = true; };
  socket.on("message", onMessage);
  await new Promise((resolve) => setTimeout(resolve, durationMs));
  socket.off("message", onMessage);
  assert.equal(received, false, "socket must not receive a document event without a subscription");
}

test("Yjs document sync is session-scoped and viewer writes are rejected", { timeout: 15000 }, async () => {
  const env = await setup();
  const source = createSharedDocument();
  try {
    const host = await createSession(env.baseUrl);
    const owner = connect(env.wsUrl, host.accessToken);
    await once(owner, "open");
    await nextMessage(owner); // session snapshot

    const join = await fetch(`${env.baseUrl}/v1/sessions/${host.sessionId}/join`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ displayName: "Viewer", inviteToken: host.inviteToken })
    });
    const guest = await join.json();
    const viewer = connect(env.wsUrl, guest.accessToken);
    await once(viewer, "open");
    await nextMessage(viewer); // session snapshot
    await nextMessage(owner); // session.join for the viewer

    const observerJoin = await fetch(`${env.baseUrl}/v1/sessions/${host.sessionId}/join`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ displayName: "Observer", inviteToken: host.inviteToken })
    });
    const observerCredentials = await observerJoin.json();
    const observer = connect(env.wsUrl, observerCredentials.accessToken);
    await once(observer, "open");
    await nextMessage(observer); // session snapshot; intentionally does not open the document
    await nextMessage(owner); // session.join for the observer
    await nextMessage(viewer); // session.join for the observer

    sendEnvelope(owner, "document.open", { documentId: "doc-main" }, host.sessionId);
    const ownerInitialSync = await nextMessage(owner);
    assert.equal(ownerInitialSync.type, "document.sync.response");

    sendEnvelope(viewer, "document.open", { documentId: "doc-main" }, host.sessionId);
    const viewerInitialSync = await nextMessage(viewer);
    assert.equal(viewerInitialSync.type, "document.sync.response");

    source.getText().insert(0, "shared state");
    sendEnvelope(owner, "document.update", {
      documentId: "doc-main",
      updateBase64: Buffer.from(source.encodeState()).toString("base64"),
      clientSequence: 1
    }, host.sessionId);
    const forwarded = await nextMessage(viewer);
    assert.equal(forwarded.type, "document.update");
    await assertNoMessage(observer);

    sendEnvelope(owner, "document.awareness", {
      documentId: "doc-main",
      state: { cursor: { line: 4, character: 2 } }
    }, host.sessionId);
    const awareness = await nextMessage(viewer);
    assert.equal(awareness.type, "document.awareness");
    await assertNoMessage(observer);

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
    const rejected = await nextMessage(viewer);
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
