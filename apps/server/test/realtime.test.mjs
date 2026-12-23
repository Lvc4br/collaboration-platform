import test from "node:test";
import { createHash, randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { once } from "node:events";
import { WebSocket } from "ws";
import { createCollaborationServer } from "../src/index.js";
import { attachRealtime } from "../src/realtime.js";
import {
  InMemorySessionRepository,
  InMemoryDocumentRepository,
  InMemoryPresenceRepository
} from "../../../packages/persistence/src/index.js";

async function setup({
  repository = new InMemorySessionRepository(),
  documentRepository = new InMemoryDocumentRepository(),
  presenceRepository,
  eventTransport,
  dispatchOutbox,
  gatewayId,
  presenceLeaseMs,
  eventRateLimits = {},
  maxConnectionsPerSession,
  maxTotalConnections,
  maxPendingMessagesPerGateway,
  authorizationHeartbeatIntervalMs,
  allowedOrigins,
  maxPendingUpgrades,
  terminalEnabled,
  invitationLifetimeMs,
  accessTokenLifetimeMs,
  refreshIdleLifetimeMs,
  refreshAbsoluteLifetimeMs,
  now,
  onOutboxDispatch,
  onOutboxListDeadLetters,
  onOutboxReplayDeadLetter,
  outboxDispatchSecret
} = {}) {
  const activePresenceRepository = presenceRepository ?? new InMemoryPresenceRepository();
  const server = createCollaborationServer({
    repository,
    ...(invitationLifetimeMs === undefined ? {} : { invitationLifetimeMs }),
    ...(accessTokenLifetimeMs === undefined ? {} : { accessTokenLifetimeMs }),
    ...(refreshIdleLifetimeMs === undefined ? {} : { refreshIdleLifetimeMs }),
    ...(refreshAbsoluteLifetimeMs === undefined ? {} : { refreshAbsoluteLifetimeMs }),
    ...(now === undefined ? {} : { now }),
    onParticipantRoleChanged: (event) => activePresenceRepository.notifyParticipantRoleChange(event),
    onParticipantLeft: (event) => activePresenceRepository.notifyParticipantLeft(event),
    onSessionClosed: (event) => activePresenceRepository.notifySessionClosed(event),
    ...(onOutboxDispatch === undefined ? {} : { onOutboxDispatch }),
    ...(onOutboxListDeadLetters === undefined ? {} : { onOutboxListDeadLetters }),
    ...(onOutboxReplayDeadLetter === undefined ? {} : { onOutboxReplayDeadLetter }),
    ...(outboxDispatchSecret === undefined ? {} : { outboxDispatchSecret })
  });
  const realtime = attachRealtime(server, {
    repository,
    documentRepository,
    presenceRepository: activePresenceRepository,
    ...(eventTransport === undefined ? {} : { eventTransport }),
    ...(dispatchOutbox === undefined ? {} : { dispatchOutbox }),
    ...(gatewayId === undefined ? {} : { gatewayId }),
    ...(presenceLeaseMs === undefined ? {} : { presenceLeaseMs }),
    eventRateLimits,
    ...(maxConnectionsPerSession === undefined ? {} : { maxConnectionsPerSession }),
    ...(maxTotalConnections === undefined ? {} : { maxTotalConnections }),
    ...(maxPendingMessagesPerGateway === undefined ? {} : { maxPendingMessagesPerGateway }),
    ...(authorizationHeartbeatIntervalMs === undefined ? {} : { authorizationHeartbeatIntervalMs }),
    ...(allowedOrigins === undefined ? {} : { allowedOrigins }),
    ...(maxPendingUpgrades === undefined ? {} : { maxPendingUpgrades }),
    ...(terminalEnabled === undefined ? {} : { terminalEnabled })
  });
  await realtime.ready;
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const wsUrl = `ws://127.0.0.1:${address.port}/v1/realtime`;
  return {
    repository, presenceRepository: activePresenceRepository, server, realtime, baseUrl, wsUrl,
    async close() {
      await realtime.close();
      for (const client of realtimeClients) client.terminate();
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      });
    }
  };
}
const realtimeClients = new Set();

function connect(url, token, extraHeaders = {}) {
  const socket = new WebSocket(url, {
    headers: { authorization: `Bearer ${token}`, ...extraHeaders }
  });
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

test("access tokens expire and refresh rotates both credentials", async () => {
  let currentTime = Date.now();
  const now = () => currentTime;
  const repository = new InMemorySessionRepository({ now });
  const env = await setup({
    repository, now,
    accessTokenLifetimeMs: 60_000,
    refreshIdleLifetimeMs: 24 * 60 * 60 * 1000,
    refreshAbsoluteLifetimeMs: 24 * 60 * 60 * 1000
  });
  try {
    const host = await createSession(env.baseUrl);
    assert.ok(host.refreshToken);
    assert.equal(host.accessExpiresAt, new Date(currentTime + 60_000).toISOString());

    currentTime += 60_000;
    const expiredAccess = await fetch(`${env.baseUrl}/v1/sessions/${host.sessionId}`, {
      headers: { authorization: `Bearer ${host.accessToken}` }
    });
    assert.equal(expiredAccess.status, 401);

    const operationId = randomUUID();
    const refreshedResponse = await fetch(`${env.baseUrl}/v1/credentials/refresh`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ refreshToken: host.refreshToken, operationId })
    });
    assert.equal(refreshedResponse.status, 200);
    const refreshed = await refreshedResponse.json();
    assert.ok(refreshed.accessToken);
    assert.ok(refreshed.refreshToken);
    assert.notEqual(refreshed.accessToken, host.accessToken);
    assert.notEqual(refreshed.refreshToken, host.refreshToken);

    const validAccess = await fetch(`${env.baseUrl}/v1/sessions/${host.sessionId}`, {
      headers: { authorization: `Bearer ${refreshed.accessToken}` }
    });
    assert.equal(validAccess.status, 200);

    const duplicate = await fetch(`${env.baseUrl}/v1/credentials/refresh`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ refreshToken: host.refreshToken, operationId })
    });
    assert.equal(duplicate.status, 409);

    const stillValid = await fetch(`${env.baseUrl}/v1/sessions/${host.sessionId}`, {
      headers: { authorization: `Bearer ${refreshed.accessToken}` }
    });
    assert.equal(stillValid.status, 200);
  } finally {
    await env.close();
  }
});

test("refresh token reuse from a different operation revokes the credential family", async () => {
  const env = await setup();
  try {
    const host = await createSession(env.baseUrl);
    const firstOperation = await fetch(`${env.baseUrl}/v1/credentials/refresh`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ refreshToken: host.refreshToken, operationId: randomUUID() })
    });
    assert.equal(firstOperation.status, 200);
    const refreshed = await firstOperation.json();

    const replay = await fetch(`${env.baseUrl}/v1/credentials/refresh`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ refreshToken: host.refreshToken, operationId: randomUUID() })
    });
    assert.equal(replay.status, 401);

    const invalidatedAccess = await fetch(`${env.baseUrl}/v1/sessions/${host.sessionId}`, {
      headers: { authorization: `Bearer ${refreshed.accessToken}` }
    });
    assert.equal(invalidatedAccess.status, 401);
  } finally {
    await env.close();
  }
});

test("session invitations expire and cannot be used after their expiry timestamp", async () => {
  let currentTime = Date.now();
  const now = () => currentTime;
  const repository = new InMemorySessionRepository({ now });
  const env = await setup({
    repository,
    now,
    invitationLifetimeMs: 5 * 60 * 1000
  });
  try {
    const host = await createSession(env.baseUrl);
    assert.equal(host.inviteExpiresAt, new Date(currentTime + 5 * 60 * 1000).toISOString());

    const validJoin = await fetch(`${env.baseUrl}/v1/sessions/${host.sessionId}/join`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ displayName: "Before expiry", inviteToken: host.inviteToken })
    });
    assert.equal(validJoin.status, 201);

    const secondHost = await createSession(env.baseUrl);
    currentTime += 5 * 60 * 1000;
    const expiredJoin = await fetch(`${env.baseUrl}/v1/sessions/${secondHost.sessionId}/join`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ displayName: "After expiry", inviteToken: secondHost.inviteToken })
    });
    assert.equal(expiredJoin.status, 404);
    assert.match((await expiredJoin.json()).error, /invitation not found/i);
  } finally {
    await env.close();
  }
});

test("only the owner can rotate or revoke a session invitation", async () => {
  const env = await setup();
  try {
    const host = await createSession(env.baseUrl);
    const invitationUrl = `${env.baseUrl}/v1/sessions/${host.sessionId}/invitation`;
    const rotateUrl = `${invitationUrl}/rotate`;
    const rotate = await fetch(rotateUrl, {
      method: "POST",
      headers: { authorization: `Bearer ${host.accessToken}` }
    });
    assert.equal(rotate.status, 200);
    const rotated = await rotate.json();
    assert.ok(rotated.inviteToken);
    assert.notEqual(rotated.inviteToken, host.inviteToken);
    assert.ok(Date.parse(rotated.inviteExpiresAt) > Date.now());

    const oldInviteJoin = await fetch(`${env.baseUrl}/v1/sessions/${host.sessionId}/join`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ displayName: "Old invitation", inviteToken: host.inviteToken })
    });
    assert.equal(oldInviteJoin.status, 404);

    const guestJoin = await fetch(`${env.baseUrl}/v1/sessions/${host.sessionId}/join`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ displayName: "Guest", inviteToken: rotated.inviteToken })
    });
    assert.equal(guestJoin.status, 201);
    const guest = await guestJoin.json();

    const guestRotate = await fetch(rotateUrl, {
      method: "POST",
      headers: { authorization: `Bearer ${guest.accessToken}` }
    });
    assert.equal(guestRotate.status, 403);

    const revoke = await fetch(invitationUrl, {
      method: "DELETE",
      headers: { authorization: `Bearer ${host.accessToken}` }
    });
    assert.equal(revoke.status, 200);
    assert.deepEqual(await revoke.json(), { revoked: true });

    const revokedJoin = await fetch(`${env.baseUrl}/v1/sessions/${host.sessionId}/join`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ displayName: "Revoked invitation", inviteToken: rotated.inviteToken })
    });
    assert.equal(revokedJoin.status, 404);

    const guestRevoke = await fetch(invitationUrl, {
      method: "DELETE",
      headers: { authorization: `Bearer ${guest.accessToken}` }
    });
    assert.equal(guestRevoke.status, 403);
  } finally {
    await env.close();
  }
});

test("realtime bounds concurrent websocket authorization lookups", { timeout: 10000 }, async () => {
  const env = await setup({ maxPendingUpgrades: 1 });
  try {
    const host = await createSession(env.baseUrl);
    const originalLookup = env.repository.getAccessIdentity.bind(env.repository);
    let releaseLookup;
    let enteredLookup;
    const lookupGate = new Promise((resolve) => { releaseLookup = resolve; });
    const lookupEntered = new Promise((resolve) => { enteredLookup = resolve; });
    env.repository.getAccessIdentity = async (...args) => {
      enteredLookup();
      await lookupGate;
      return originalLookup(...args);
    };

    const first = connect(env.wsUrl, host.accessToken);
    first.on("error", () => {});
    await lookupEntered;

    const second = connect(env.wsUrl, host.accessToken);
    second.on("error", () => {});
    const rejected = new Promise((resolve) => {
      second.once("unexpected-response", (_request, response) => resolve(response.statusCode));
    });
    assert.equal(await rejected, 503);

    releaseLookup();
    const snapshot = nextMessage(first, "admitted websocket snapshot");
    await once(first, "open");
    assert.equal((await snapshot).type, "session.snapshot");
    first.close();
    second.terminate();
  } finally {
    await env.close();
  }
});

test("realtime shutdown closes pending websocket authorization handshakes", { timeout: 10000 }, async () => {
  const env = await setup({ maxPendingUpgrades: 1 });
  try {
    const host = await createSession(env.baseUrl);
    const originalLookup = env.repository.getAccessIdentity.bind(env.repository);
    let releaseLookup;
    let enteredLookup;
    const lookupGate = new Promise((resolve) => { releaseLookup = resolve; });
    const lookupEntered = new Promise((resolve) => { enteredLookup = resolve; });
    env.repository.getAccessIdentity = async (...args) => {
      enteredLookup();
      await lookupGate;
      return originalLookup(...args);
    };

    const client = connect(env.wsUrl, host.accessToken);
    client.on("error", () => {});
    let opened = false;
    client.once("open", () => { opened = true; });
    await lookupEntered;

    const handshakeAborted = new Promise((resolve) => client.once("error", resolve));
    env.realtime.close();
    releaseLookup();
    const error = await handshakeAborted;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(error.code, "ECONNRESET");
    assert.equal(opened, false, "a pending handshake must not complete after shutdown");
    assert.equal(client.readyState, WebSocket.CLOSED);
  } finally {
    await env.close();
  }
});

test("realtime rejects untrusted websocket origins and accepts configured origins", { timeout: 10000 }, async () => {
  const env = await setup({ allowedOrigins: ["https://editor.example"] });
  try {
    const host = await createSession(env.baseUrl);
    const rejected = connect(env.wsUrl, host.accessToken, { origin: "https://attacker.example" });
    rejected.on("error", () => {});
    const denied = new Promise((resolve) => {
      rejected.once("unexpected-response", (_request, response) => resolve(response.statusCode));
    });
    assert.equal(await denied, 403);
    rejected.terminate();

    const trusted = connect(env.wsUrl, host.accessToken, { origin: "https://editor.example" });
    const snapshot = nextMessage(trusted, "trusted-origin snapshot");
    await once(trusted, "open");
    assert.equal((await snapshot).type, "session.snapshot");
    trusted.close();
  } finally {
    await env.close();
  }
});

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

test("realtime authorization heartbeat checks sockets concurrently in bounded batches", { timeout: 10000 }, async () => {
  const repository = new InMemorySessionRepository();
  const env = await setup({ repository, authorizationHeartbeatIntervalMs: 100 });
  let releaseChecks;
  let restoreLookup;
  try {
    const host = await createSession(env.baseUrl);
    const sockets = [connect(env.wsUrl, host.accessToken), connect(env.wsUrl, host.accessToken)];
    for (const socket of sockets) {
      await once(socket, "open");
      await nextMessageType(socket, "session.snapshot");
    }

    const originalLookup = repository.getAccessIdentity.bind(repository);
    let entered = 0;
    let resolveConcurrent;
    const concurrentChecks = new Promise((resolve) => { resolveConcurrent = resolve; });
    const blocked = new Promise((resolve) => { releaseChecks = resolve; });
    repository.getAccessIdentity = async (...args) => {
      entered += 1;
      if (entered >= 2) resolveConcurrent();
      await blocked;
      return originalLookup(...args);
    };
    restoreLookup = () => { repository.getAccessIdentity = originalLookup; };

    await Promise.race([
      concurrentChecks,
      new Promise((_, reject) => setTimeout(
        () => reject(new Error("Heartbeat authorization checks were serialized.")), 2000
      ))
    ]);
    assert.ok(entered >= 2);
  } finally {
    releaseChecks?.();
    restoreLookup?.();
    await env.close();
  }
});

test("realtime gateway enforces an aggregate pending-message cap", { timeout: 15000 }, async () => {
  const repository = new InMemorySessionRepository();
  const env = await setup({ repository, maxPendingMessagesPerGateway: 2 });
  let releaseAuthorization;
  try {
    const host = await createSession(env.baseUrl);
    const socket = connect(env.wsUrl, host.accessToken);
    await once(socket, "open");
    await nextMessageType(socket, "session.snapshot");

    const originalGetAccessIdentity = repository.getAccessIdentity.bind(repository);
    let authorizationStarted;
    const started = new Promise((resolve) => { authorizationStarted = resolve; });
    const blocked = new Promise((resolve) => { releaseAuthorization = resolve; });
    repository.getAccessIdentity = async (...args) => {
      authorizationStarted();
      await blocked;
      return originalGetAccessIdentity(...args);
    };

    sendEnvelope(socket, "presence.update", { state: "active" }, host.sessionId);
    await started;
    sendEnvelope(socket, "presence.update", { state: "idle" }, host.sessionId);
    sendEnvelope(socket, "presence.update", { state: "focused" }, host.sessionId);

    const [code] = await once(socket, "close");
    assert.equal(code, 1013);
  } finally {
    releaseAuthorization?.();
    await env.close();
  }
});

test("realtime sockets reject envelopes that claim another session", { timeout: 15000 }, async () => {
  const env = await setup();
  try {
    const ownSession = await createSession(env.baseUrl);
    const otherSession = await createSession(env.baseUrl);
    const socket = connect(env.wsUrl, ownSession.accessToken);
    const queue = createMessageQueue(socket);
    await once(socket, "open");
    assert.equal((await queue.next("session.snapshot")).type, "session.snapshot");

    const closed = once(socket, "close");
    sendEnvelope(socket, "presence.update", { state: "active" }, otherSession.sessionId);
    const [code] = await closed;
    assert.equal(code, 1008);
  } finally {
    await env.close();
  }
});

test("identical document IDs remain isolated across separate sessions", { timeout: 20000 }, async () => {
  const env = await setup();
  const source = createSharedDocument();
  const replica = createSharedDocument();
  try {
    const firstSession = await createSession(env.baseUrl);
    const secondSession = await createSession(env.baseUrl);
    const firstOwner = connect(env.wsUrl, firstSession.accessToken);
    const firstQueue = createMessageQueue(firstOwner);
    await once(firstOwner, "open");
    assert.equal((await firstQueue.next("session.snapshot")).type, "session.snapshot");

    sendEnvelope(firstOwner, "document.open", { documentId: "same-document-id" }, firstSession.sessionId);
    assert.equal((await firstQueue.next("document.sync.response")).type, "document.sync.response");

    source.getText().insert(0, "private to first session");
    sendEnvelope(firstOwner, "document.update", {
      documentId: "same-document-id",
      operationId: randomUUID(),
      clientSequence: 1,
      updateBase64: Buffer.from(source.encodeState()).toString("base64")
    }, firstSession.sessionId);
    const accepted = await firstQueue.next("document.update.ack");
    assert.equal(accepted.type, "document.update.ack");

    const secondOwner = connect(env.wsUrl, secondSession.accessToken);
    const secondQueue = createMessageQueue(secondOwner);
    await once(secondOwner, "open");
    assert.equal((await secondQueue.next("session.snapshot")).type, "session.snapshot");
    sendEnvelope(secondOwner, "document.open", { documentId: "same-document-id" }, secondSession.sessionId);
    const isolatedSync = await secondQueue.next("document.sync.response");
    assert.equal(isolatedSync.type, "document.sync.response");
    replica.applyUpdate(new Uint8Array(Buffer.from(isolatedSync.payload.updateBase64, "base64")));
    assert.equal(replica.getText().toString(), "");

    firstOwner.close();
    secondOwner.close();
  } finally {
    source.destroy();
    replica.destroy();
    await env.close();
  }
});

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

    const rejectedOperationId = randomUUID();
    sendEnvelope(viewer, "document.update", {
      documentId: "doc-main", updateBase64: "AQ==", clientSequence: 1,
      operationId: rejectedOperationId
    }, host.sessionId);
    const rejected = await nextMessage(viewer, "viewer read-only rejection");
    assert.equal(rejected.type, "protocol.error");
    assert.equal(rejected.payload.code, "READ_ONLY");
    assert.equal(rejected.payload.operationId, rejectedOperationId);

    owner.close();
    viewer.close();
    observer.close();
  } finally {
    source.destroy();
    await env.close();
  }
});

test("document update ACK is sent only after durable append and duplicate retries return the original sequence", { timeout: 15000 }, async () => {
  const documentRepository = new InMemoryDocumentRepository();
  const env = await setup({ documentRepository });
  const source = createSharedDocument();
  try {
    const host = await createSession(env.baseUrl);
    const owner = connect(env.wsUrl, host.accessToken);
    const queue = createMessageQueue(owner);
    await once(owner, "open");
    assert.equal((await queue.next("session.snapshot")).type, "session.snapshot");
    sendEnvelope(owner, "document.open", { documentId: "ack-doc" }, host.sessionId);
    assert.equal((await queue.next("document.sync.response")).type, "document.sync.response");

    source.getText().insert(0, "durably acknowledged");
    const updateBase64 = Buffer.from(source.encodeState()).toString("base64");
    const operationId = "2f1b5a7e-4b8d-4a3c-9a21-8f7d6c5b4a30";
    const payload = { documentId: "ack-doc", operationId, updateBase64, clientSequence: 1 };

    sendEnvelope(owner, "document.update", payload, host.sessionId);
    const firstAck = await queue.next("document.update.ack");
    assert.equal(firstAck.payload.operationId, operationId);
    assert.equal(firstAck.payload.serverSequence, 1);
    assert.equal((await documentRepository.getUpdates({
      sessionId: host.sessionId, documentId: "ack-doc"
    })).length, 1);

    sendEnvelope(owner, "document.update", payload, host.sessionId);
    const retryAck = await queue.next("document.update.ack");
    assert.equal(retryAck.payload.operationId, operationId);
    assert.equal(retryAck.payload.serverSequence, firstAck.payload.serverSequence);
    assert.equal((await documentRepository.getUpdates({
      sessionId: host.sessionId, documentId: "ack-doc"
    })).length, 1);
    owner.close();
  } finally {
    source.destroy();
    await env.close();
  }
});

test("reusing a document operation ID with different content is rejected without a second append", { timeout: 15000 }, async () => {
  const documentRepository = new InMemoryDocumentRepository();
  const env = await setup({ documentRepository });
  const originalSource = createSharedDocument();
  const conflictingSource = createSharedDocument();
  let owner;
  try {
    const host = await createSession(env.baseUrl);
    owner = connect(env.wsUrl, host.accessToken);
    const queue = createMessageQueue(owner);
    await once(owner, "open");
    assert.equal((await queue.next("session.snapshot")).type, "session.snapshot");
    sendEnvelope(owner, "document.open", { documentId: "operation-conflict" }, host.sessionId);
    assert.equal((await queue.next("document.sync.response")).type, "document.sync.response");

    originalSource.getText().insert(0, "original operation payload");
    const operationId = randomUUID();
    sendEnvelope(owner, "document.update", {
      documentId: "operation-conflict",
      operationId,
      updateBase64: Buffer.from(originalSource.encodeState()).toString("base64"),
      clientSequence: 1
    }, host.sessionId);
    const ack = await queue.next("document.update.ack");
    assert.equal(ack.payload.operationId, operationId);
    assert.equal(ack.payload.serverSequence, 1);

    conflictingSource.getText().insert(0, "different payload for same operation");
    sendEnvelope(owner, "document.update", {
      documentId: "operation-conflict",
      operationId,
      updateBase64: Buffer.from(conflictingSource.encodeState()).toString("base64"),
      clientSequence: 2
    }, host.sessionId);
    const rejected = await queue.next("document.update.rejected");
    assert.equal(rejected.payload.operationId, operationId);
    assert.equal(rejected.payload.code, "PERSISTENCE_FAILED");

    const durable = await documentRepository.getDocumentState({
      sessionId: host.sessionId,
      documentId: "operation-conflict"
    });
    assert.equal(durable.updates.length, 1);
    assert.equal(durable.updates[0].sequence, ack.payload.serverSequence);
  } finally {
    owner?.close();
    originalSource.destroy();
    conflictingSource.destroy();
    await env.close();
  }
});

test("duplicate update retry reconciles missing cross-gateway commits before fan-out", { timeout: 15000 }, async () => {
  const documentRepository = new InMemoryDocumentRepository();
  const env = await setup({ documentRepository });
  const remoteSource = createSharedDocument();
  const retrySource = createSharedDocument();
  const observerReplica = createSharedDocument();
  let owner;
  let observer;
  try {
    const host = await createSession(env.baseUrl);
    owner = connect(env.wsUrl, host.accessToken);
    const ownerQueue = createMessageQueue(owner);
    await once(owner, "open");
    await ownerQueue.next("session.snapshot");
    observer = connect(env.wsUrl, host.accessToken);
    const observerQueue = createMessageQueue(observer);
    await once(observer, "open");
    await observerQueue.next("session.snapshot");

    for (const [socket, queue] of [[owner, ownerQueue], [observer, observerQueue]]) {
      sendEnvelope(socket, "document.open", { documentId: "duplicate-reconcile" }, host.sessionId);
      assert.equal((await queue.next("document.sync.response")).type, "document.sync.response");
    }

    remoteSource.getText().insert(0, "committed on another gateway ");
    retrySource.getText().insert(0, "retried operation ");
    const remoteUpdate = Buffer.from(remoteSource.encodeState());
    const retryUpdate = Buffer.from(retrySource.encodeState());
    const operationId = "4a1c9d20-8b73-4e65-a102-7c9d8e6f5a40";
    const updateId = createHash("sha256")
      .update(`${host.participantId}:${operationId}`).digest("hex");

    const remoteCommit = await documentRepository.appendUpdate({
      sessionId: host.sessionId, documentId: "duplicate-reconcile",
      updateId: "remote-gateway-commit", update: remoteUpdate, expectedSequence: 0
    });
    assert.equal(remoteCommit.sequence, 1);
    const originalCommit = await documentRepository.appendUpdate({
      sessionId: host.sessionId, documentId: "duplicate-reconcile",
      updateId, update: retryUpdate, expectedSequence: 1
    });
    assert.equal(originalCommit.sequence, 2);

    sendEnvelope(owner, "document.update", {
      documentId: "duplicate-reconcile", operationId,
      updateBase64: retryUpdate.toString("base64"), clientSequence: 1
    }, host.sessionId);

    const ack = await ownerQueue.next("document.update.ack");
    assert.equal(ack.type, "document.update.ack");
    assert.equal(ack.payload.serverSequence, 2);

    const fanout = await observerQueue.next("document.update");
    assert.equal(fanout.type, "document.update");
    observerReplica.applyUpdate(new Uint8Array(Buffer.from(fanout.payload.updateBase64, "base64")));
    assert.match(observerReplica.getText().toString(), /committed on another gateway/);
    assert.match(observerReplica.getText().toString(), /retried operation/);

    const durable = await documentRepository.getDocumentState({
      sessionId: host.sessionId, documentId: "duplicate-reconcile"
    });
    assert.equal(durable.updates.length, 2);
  } finally {
    owner?.close();
    observer?.close();
    remoteSource.destroy();
    retrySource.destroy();
    observerReplica.destroy();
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

test("stale durable replicas receive a resynchronization error and are not broadcast", { timeout: 15000 }, async () => {
  const backing = new InMemoryDocumentRepository();
  const documentRepository = {
    ensureDocument: (input) => backing.ensureDocument(input),
    getDocumentSnapshot: (input) => backing.getDocumentSnapshot(input),
    getDocumentState: (input) => backing.getDocumentState(input),
    getUpdates: (input) => backing.getUpdates(input),
    compactDocument: (input) => backing.compactDocument(input),
    storeSnapshot: (input) => backing.storeSnapshot(input),
    appendUpdate: async () => {
      throw new Error("Document replica is stale; reopen and synchronize before writing.");
    }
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
    const updateBase64 = Buffer.from(source.encodeState()).toString("base64");
    sendEnvelope(owner, "document.update", {
      documentId: "fail-closed-doc",
      operationId: "2f1b5a7e-4b8d-4a3c-9a21-8f7d6c5b4a31",
      updateBase64,
      clientSequence: 1
    }, host.sessionId);

    const rejected = await nextMessage(owner, "stale durable update rejection");
    assert.equal(rejected.type, "document.update.rejected");
    assert.equal(rejected.payload.code, "DOCUMENT_STALE");
    assert.match(rejected.payload.message, /Keep it pending/);
    await expectNoMessage(secondConnection);

    sendEnvelope(owner, "document.update", {
      documentId: "fail-closed-doc",
      updateBase64,
      clientSequence: 1
    }, host.sessionId);
    const legacyError = await nextMessage(owner, "legacy stale replica protocol error");
    assert.equal(legacyError.type, "protocol.error");
    assert.equal(legacyError.payload.code, "DOCUMENT_STALE");
    assert.match(legacyError.payload.message, /newer document version/);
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
    const observerMessages = createMessageQueue(observer);

    for (const socket of [owner, viewer, observer]) {
      sendEnvelope(socket, "document.open", { documentId: "large-doc" }, host.sessionId);
      assert.equal((await nextMessage(socket, "large document open")).type, "document.sync.response");
    }

    source.getText().insert(0, "large collaborative payload ".repeat(5000));
    const update = Buffer.from(source.encodeState());
    assert.ok(update.byteLength > 64 * 1024);
    const outboundStartPromise = observerMessages.next("document.transfer.start");
    const outboundCompletePromise = observerMessages.next("document.transfer.complete");
    const ownerTransferErrorPromise = nextMessageType(owner, "protocol.error", "owner transfer error");
    const ownerTransferAckPromise = nextMessageType(owner, "document.transfer.ack", "owner transfer commit ACK");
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
    const ownerAck = await ownerTransferAckPromise;
    assert.equal(ownerAck.payload.transferId, transferId);
    const start = outcome.value;
    assert.equal(start.type, "document.transfer.start");
    const received = Buffer.alloc(start.payload.totalBytes);
    const chunkCount = Math.ceil(start.payload.totalBytes / start.payload.chunkSize);
    for (let index = 0; index < chunkCount; index += 1) {
      const chunkMessage = await observerMessages.next("document.transfer.chunk");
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


test("failed snapshot persistence keeps the completed transfer retryable until durable commit", { timeout: 20000 }, async () => {
  const documentRepository = new InMemoryDocumentRepository();
  const originalStoreSnapshot = documentRepository.storeSnapshot.bind(documentRepository);
  let attempts = 0;
  documentRepository.storeSnapshot = async (input) => {
    attempts += 1;
    if (attempts === 1) throw new Error("temporary persistence outage");
    return originalStoreSnapshot(input);
  };
  const env = await setup({ documentRepository });
  const source = createSharedDocument();
  try {
    const host = await createSession(env.baseUrl);
    const owner = connect(env.wsUrl, host.accessToken);
    const snapshot = nextMessage(owner, "transfer retry owner snapshot");
    await once(owner, "open");
    await snapshot;
    sendEnvelope(owner, "document.open", { documentId: "retry-doc" }, host.sessionId);
    assert.equal((await nextMessage(owner, "retry document open")).type, "document.sync.response");

    source.getText().insert(0, "retryable durable transfer payload");
    const update = Buffer.from(source.encodeState());
    const transferId = randomUUID();
    const chunkSize = 48 * 1024;
    sendEnvelope(owner, "document.transfer.start", {
      documentId: "retry-doc", transferId, totalBytes: update.byteLength,
      chunkSize, sha256: createHash("sha256").update(update).digest("hex")
    }, host.sessionId);
    sendEnvelope(owner, "document.transfer.chunk", {
      documentId: "retry-doc", transferId, chunkIndex: 0, dataBase64: update.toString("base64")
    }, host.sessionId);

    const firstFailure = nextMessageType(owner, "protocol.error", "first persistence failure");
    sendEnvelope(owner, "document.transfer.complete", { documentId: "retry-doc", transferId }, host.sessionId);
    const failure = await firstFailure;
    assert.equal(failure.payload.code, "DOCUMENT_OPERATION_FAILED");
    assert.equal(failure.payload.transferId, transferId, "the sender must be able to correlate a transfer rejection without waiting for ACK timeout");
    assert.equal(attempts, 1);

    // Replay the complete sender sequence after the transient persistence
    // failure. The server must resume the same reservation and accept only
    // byte-identical chunks before the durable retry can be acknowledged.
    sendEnvelope(owner, "document.transfer.start", {
      documentId: "retry-doc", transferId, totalBytes: update.byteLength,
      chunkSize, sha256: createHash("sha256").update(update).digest("hex")
    }, host.sessionId);
    sendEnvelope(owner, "document.transfer.chunk", {
      documentId: "retry-doc", transferId, chunkIndex: 0, dataBase64: update.toString("base64")
    }, host.sessionId);
    const ackPromise = nextMessageType(owner, "document.transfer.ack", "retry transfer durable ACK");
    sendEnvelope(owner, "document.transfer.complete", { documentId: "retry-doc", transferId }, host.sessionId);
    const ack = await ackPromise;
    assert.equal(ack.payload.transferId, transferId);
    assert.equal(attempts, 2);

    const stored = await documentRepository.getDocumentSnapshot({
      sessionId: host.sessionId, documentId: "retry-doc"
    });
    assert.ok(stored.snapshot);
    const replica = createSharedDocument();
    try {
      replica.applySnapshot(stored.snapshot);
      assert.equal(replica.getText().toString(), source.getText().toString());
    } finally {
      replica.destroy();
    }
    owner.close();
  } finally {
    source.destroy();
    await env.close();
  }
});


test("stale transfer persistence rejection releases the assembled buffer", { timeout: 20000 }, async () => {
  const documentRepository = new InMemoryDocumentRepository();
  let persistenceAttempts = 0;
  documentRepository.storeSnapshot = async () => {
    persistenceAttempts += 1;
    throw new Error("Document replica is stale; reopen and synchronize before writing.");
  };
  const env = await setup({ documentRepository });
  const source = createSharedDocument();
  try {
    const host = await createSession(env.baseUrl);
    const owner = connect(env.wsUrl, host.accessToken);
    const snapshot = nextMessage(owner, "stale transfer owner snapshot");
    await once(owner, "open");
    await snapshot;
    sendEnvelope(owner, "document.open", { documentId: "stale-transfer-doc" }, host.sessionId);
    await nextMessage(owner, "stale transfer document open");

    source.getText().insert(0, "stale transfer payload");
    const update = Buffer.from(source.encodeState());
    const transferId = randomUUID();
    sendEnvelope(owner, "document.transfer.start", {
      documentId: "stale-transfer-doc", transferId, totalBytes: update.byteLength,
      chunkSize: 48 * 1024, sha256: createHash("sha256").update(update).digest("hex")
    }, host.sessionId);
    sendEnvelope(owner, "document.transfer.chunk", {
      documentId: "stale-transfer-doc", transferId, chunkIndex: 0, dataBase64: update.toString("base64")
    }, host.sessionId);

    const staleErrorPromise = nextMessageType(owner, "protocol.error", "stale transfer rejection");
    sendEnvelope(owner, "document.transfer.complete", { documentId: "stale-transfer-doc", transferId }, host.sessionId);
    const staleError = await staleErrorPromise;
    assert.equal(staleError.payload.code, "DOCUMENT_STALE");

    const rejectedRetryPromise = nextMessageType(owner, "protocol.error", "rejected transfer is no longer retained");
    sendEnvelope(owner, "document.transfer.complete", { documentId: "stale-transfer-doc", transferId }, host.sessionId);
    const rejectedRetry = await rejectedRetryPromise;
    assert.equal(rejectedRetry.payload.code, "DOCUMENT_OPERATION_FAILED");
    assert.equal(persistenceAttempts, 1, "the rejected transfer must not reach persistence again");
    owner.close();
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


test("new document subscribers receive cached awareness and stale cursors are removed", { timeout: 15000 }, async () => {
  const env = await setup();
  try {
    const host = await createSession(env.baseUrl);
    const owner = connect(env.wsUrl, host.accessToken);
    const ownerSnapshot = nextMessage(owner, "awareness owner session snapshot");
    await once(owner, "open");
    await ownerSnapshot;
    sendEnvelope(owner, "document.open", { documentId: "awareness-doc" }, host.sessionId);
    assert.equal((await nextMessage(owner, "awareness owner initial sync")).type, "document.sync.response");

    const state = {
      cursor: { line: 2, character: 4 },
      selection: { anchorLine: 2, anchorCharacter: 1, activeLine: 2, activeCharacter: 4 }
    };
    sendEnvelope(owner, "document.awareness", { documentId: "awareness-doc", state }, host.sessionId);
    await new Promise((resolve) => setTimeout(resolve, 30));

    const join = await fetch(`${env.baseUrl}/v1/sessions/${host.sessionId}/join`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ displayName: "Late viewer", inviteToken: host.inviteToken })
    });
    const guest = await join.json();
    const viewer = connect(env.wsUrl, guest.accessToken);
    const viewerSnapshot = nextMessage(viewer, "awareness viewer session snapshot");
    await once(viewer, "open");
    await viewerSnapshot;
    const cachedAwarenessPromise = nextMessageType(viewer, "document.awareness", "cached awareness state");
    sendEnvelope(viewer, "document.open", { documentId: "awareness-doc" }, host.sessionId);
    assert.equal((await nextMessage(viewer, "late viewer document sync")).type, "document.sync.response");
    const cached = await cachedAwarenessPromise;
    assert.equal(cached.type, "document.awareness");
    assert.equal(cached.senderId, host.participantId);
    assert.deepEqual(cached.payload.state, state);

    const removal = nextMessage(viewer, "awareness removal after owner closes document");
    sendEnvelope(owner, "document.close", { documentId: "awareness-doc" }, host.sessionId);
    const removed = await removal;
    assert.equal(removed.type, "document.awareness.remove");
    assert.equal(removed.payload.participantId, host.participantId);
    owner.close();
    viewer.close();
  } finally {
    await env.close();
  }
});


test("local awareness writes cannot be overwritten by an in-flight stale awareness snapshot", { timeout: 15000 }, async () => {
  const repository = new InMemorySessionRepository();
  const presenceRepository = new InMemoryPresenceRepository();
  const originalListAwareness = presenceRepository.listAwareness.bind(presenceRepository);
  let blockNextRead = true;
  let signalReadStarted;
  const readStarted = new Promise((resolve) => { signalReadStarted = resolve; });
  let releaseRead;
  const readGate = new Promise((resolve) => { releaseRead = resolve; });
  presenceRepository.listAwareness = async (input) => {
    const snapshot = await originalListAwareness(input);
    if (blockNextRead) {
      blockNextRead = false;
      signalReadStarted();
      await readGate;
    }
    return snapshot;
  };
  const env = await setup({ repository, presenceRepository });
  let owner;
  let observer;
  try {
    const host = await createSession(env.baseUrl);
    owner = connect(env.wsUrl, host.accessToken);
    const ownerQueue = createMessageQueue(owner);
    await once(owner, "open");
    await ownerQueue.next("session.snapshot");

    observer = connect(env.wsUrl, host.accessToken);
    const observerQueue = createMessageQueue(observer);
    await once(observer, "open");
    await observerQueue.next("session.snapshot");

    for (const [socket, queue] of [[owner, ownerQueue], [observer, observerQueue]]) {
      sendEnvelope(socket, "document.open", { documentId: "awareness-queue-race" }, host.sessionId);
      assert.equal((await queue.next("document.sync.response")).type, "document.sync.response");
    }

    const firstState = { cursor: { line: 1, character: 1 } };
    sendEnvelope(owner, "document.awareness", {
      documentId: "awareness-queue-race", state: firstState
    }, host.sessionId);
    await readStarted;

    const secondState = { cursor: { line: 9, character: 7 } };
    sendEnvelope(owner, "document.awareness", {
      documentId: "awareness-queue-race", state: secondState
    }, host.sessionId);

    releaseRead();
    const firstUpdate = await observerQueue.next("document.awareness");
    const secondUpdate = await observerQueue.next("document.awareness");
    assert.deepEqual(firstUpdate.payload.state, firstState);
    assert.deepEqual(secondUpdate.payload.state, secondState);
  } finally {
    releaseRead();
    owner?.terminate();
    observer?.terminate();
    await env.close();
  }
});


test("active websocket connections use the latest owner-assigned participant role", { timeout: 20000 }, async () => {
  const env = await setup();
  const source = createSharedDocument();
  try {
    const host = await createSession(env.baseUrl);
    const owner = connect(env.wsUrl, host.accessToken);
    const ownerSnapshot = nextMessage(owner, "role-refresh owner snapshot");
    await once(owner, "open");
    await ownerSnapshot;

    const join = await fetch(`${env.baseUrl}/v1/sessions/${host.sessionId}/join`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ displayName: "Role changes", inviteToken: host.inviteToken })
    });
    const guest = await join.json();
    const editor = connect(env.wsUrl, guest.accessToken);
    const editorSnapshot = nextMessage(editor, "role-refresh editor snapshot");
    await once(editor, "open");
    await editorSnapshot;
    assert.equal((await nextMessage(owner, "guest join presence")).type, "session.join");

    sendEnvelope(owner, "document.open", { documentId: "role-refresh-doc" }, host.sessionId);
    assert.equal((await nextMessage(owner, "owner role-refresh document open")).type, "document.sync.response");
    sendEnvelope(editor, "document.open", { documentId: "role-refresh-doc" }, host.sessionId);
    assert.equal((await nextMessage(editor, "editor role-refresh document open")).type, "document.sync.response");

    const promote = await fetch(`${env.baseUrl}/v1/sessions/${host.sessionId}/participants/${guest.participantId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", authorization: `Bearer ${host.accessToken}` },
      body: JSON.stringify({ role: "editor" })
    });
    assert.equal(promote.status, 200);
    const promotedEvent = await nextMessage(owner, "participant promotion event");
    assert.deepEqual(promotedEvent.payload, { participantId: guest.participantId, role: "editor" });

    source.getText().insert(0, "editor write");
    sendEnvelope(editor, "document.update", {
      documentId: "role-refresh-doc",
      updateBase64: Buffer.from(source.encodeState()).toString("base64"),
      clientSequence: 1
    }, host.sessionId);
    const accepted = await nextMessage(owner, "write after editor promotion");
    assert.equal(accepted.type, "document.update");

    const pendingTransferId = randomUUID();
    const pendingTransferBytes = Buffer.from(source.encodeState());
    const pendingTransferDigest = createHash("sha256").update(pendingTransferBytes).digest("hex");
    sendEnvelope(editor, "document.transfer.start", {
      documentId: "role-refresh-doc", transferId: pendingTransferId,
      totalBytes: pendingTransferBytes.length, chunkSize: pendingTransferBytes.length,
      sha256: pendingTransferDigest
    }, host.sessionId);
    // A queued sync response is a barrier proving the transfer reservation
    // exists before the owner changes the participant role.
    sendEnvelope(editor, "document.sync.request", {
      documentId: "role-refresh-doc", stateVectorBase64: "AA=="
    }, host.sessionId);
    assert.equal((await nextMessage(editor, "transfer start processing barrier")).type, "document.sync.response");

    const ownerDemotionEvent = nextMessage(owner, "participant demotion event for owner");
    const editorDemotionEvent = nextMessage(editor, "participant demotion event for editor");
    const demote = await fetch(`${env.baseUrl}/v1/sessions/${host.sessionId}/participants/${guest.participantId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", authorization: `Bearer ${host.accessToken}` },
      body: JSON.stringify({ role: "viewer" })
    });
    assert.equal(demote.status, 200);
    for (const event of await Promise.all([ownerDemotionEvent, editorDemotionEvent])) {
      assert.deepEqual(event.payload, { participantId: guest.participantId, role: "viewer" });
    }

    source.getText().insert(source.getText().length, " forbidden");
    sendEnvelope(editor, "document.update", {
      documentId: "role-refresh-doc",
      updateBase64: Buffer.from(source.encodeState()).toString("base64"),
      clientSequence: 2
    }, host.sessionId);
    const denied = await nextMessage(editor, "write after viewer demotion");
    assert.equal(denied.type, "protocol.error");
    assert.equal(denied.payload.code, "READ_ONLY");

    sendEnvelope(editor, "document.transfer.chunk", {
      documentId: "role-refresh-doc", transferId: pendingTransferId,
      chunkIndex: 0, dataBase64: pendingTransferBytes.toString("base64")
    }, host.sessionId);
    const transferDenied = await nextMessage(editor, "pending transfer after viewer demotion");
    assert.equal(transferDenied.type, "protocol.error");
    assert.equal(transferDenied.payload.code, "READ_ONLY");

    const rePromote = await fetch(`${env.baseUrl}/v1/sessions/${host.sessionId}/participants/${guest.participantId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", authorization: `Bearer ${host.accessToken}` },
      body: JSON.stringify({ role: "editor" })
    });
    assert.equal(rePromote.status, 200);
    await Promise.all([
      nextMessage(owner, "participant re-promotion event for owner"),
      nextMessage(editor, "participant re-promotion event for editor")
    ]);

    // Reusing the transfer ID with a different declaration proves the old
    // reservation was released by the read-only rejection.
    const replacementBytes = Buffer.concat([pendingTransferBytes, Buffer.from([0])]);
    sendEnvelope(editor, "document.transfer.start", {
      documentId: "role-refresh-doc", transferId: pendingTransferId,
      totalBytes: replacementBytes.length, chunkSize: replacementBytes.length,
      sha256: createHash("sha256").update(replacementBytes).digest("hex")
    }, host.sessionId);
    sendEnvelope(editor, "document.transfer.abort", {
      documentId: "role-refresh-doc", transferId: pendingTransferId
    }, host.sessionId);
    await expectNoMessage(editor);
    await expectNoMessage(owner);
    owner.close();
    editor.close();
  } finally {
    source.destroy();
    await env.close();
  }
});

test("queued realtime writes recheck authorization after a concurrent role downgrade", { timeout: 20000 }, async () => {
  const env = await setup();
  const source = createSharedDocument();
  let releaseLookup;
  let enteredLookup;
  const lookupGate = new Promise((resolve) => { releaseLookup = resolve; });
  const lookupEntered = new Promise((resolve) => { enteredLookup = resolve; });
  try {
    const host = await createSession(env.baseUrl);
    const owner = connect(env.wsUrl, host.accessToken);
    const ownerMessages = createMessageQueue(owner);
    await once(owner, "open");
    await ownerMessages.next("session.snapshot");

    const join = await fetch(`${env.baseUrl}/v1/sessions/${host.sessionId}/join`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ displayName: "Queued role change", inviteToken: host.inviteToken })
    });
    assert.equal(join.status, 201);
    const guest = await join.json();

    const editor = connect(env.wsUrl, guest.accessToken);
    const editorMessages = createMessageQueue(editor);
    await once(editor, "open");
    await editorMessages.next("session.snapshot");
    await ownerMessages.next("session.join");

    const promote = await fetch(`${env.baseUrl}/v1/sessions/${host.sessionId}/participants/${guest.participantId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", authorization: `Bearer ${host.accessToken}` },
      body: JSON.stringify({ role: "editor" })
    });
    assert.equal(promote.status, 200);
    await Promise.all([
      ownerMessages.next("permission.changed"),
      editorMessages.next("permission.changed")
    ]);

    const originalLookup = env.repository.getAccessIdentity.bind(env.repository);
    const guestTokenHash = createHash("sha256").update(guest.accessToken).digest("hex");
    let gateNextGuestLookup = false;
    env.repository.getAccessIdentity = async (tokenHash) => {
      if (tokenHash === guestTokenHash && gateNextGuestLookup) {
        gateNextGuestLookup = false;
        enteredLookup();
        await lookupGate;
      }
      return originalLookup(tokenHash);
    };

    sendEnvelope(owner, "document.open", { documentId: "queued-role-race" }, host.sessionId);
    await ownerMessages.next("document.sync.response");
    sendEnvelope(editor, "document.open", { documentId: "queued-role-race" }, host.sessionId);
    await editorMessages.next("document.sync.response");

    source.getText().insert(0, "must remain uncommitted");
    gateNextGuestLookup = true;
    sendEnvelope(editor, "document.update", {
      documentId: "queued-role-race",
      updateBase64: Buffer.from(source.encodeState()).toString("base64"),
      clientSequence: 1
    }, host.sessionId);
    await lookupEntered;

    const demote = await fetch(`${env.baseUrl}/v1/sessions/${host.sessionId}/participants/${guest.participantId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", authorization: `Bearer ${host.accessToken}` },
      body: JSON.stringify({ role: "viewer" })
    });
    assert.equal(demote.status, 200);

    releaseLookup();
    const denied = await editorMessages.next("protocol.error");
    assert.equal(denied.payload.code, "READ_ONLY");
  } finally {
    releaseLookup?.();
    source.destroy();
    await env.close();
  }
});

test("deployment can disable shared-terminal messages without affecting realtime sessions", { timeout: 20000 }, async () => {
  const env = await setup({ terminalEnabled: false });
  try {
    const host = await createSession(env.baseUrl);
    const owner = connect(env.wsUrl, host.accessToken);
    const ownerMessages = createMessageQueue(owner);
    await once(owner, "open");
    await ownerMessages.next("session.snapshot");

    const join = await fetch(`${env.baseUrl}/v1/sessions/${host.sessionId}/join`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ displayName: "Disabled terminal editor", inviteToken: host.inviteToken })
    });
    assert.equal(join.status, 201);
    const guest = await join.json();
    const editor = connect(env.wsUrl, guest.accessToken);
    const editorMessages = createMessageQueue(editor);
    await once(editor, "open");
    await editorMessages.next("session.snapshot");
    await ownerMessages.next("session.join");

    sendEnvelope(editor, "terminal.request", {
      requestId: randomUUID(), requestedActions: ["input"], requestedTtlMs: 60_000
    }, host.sessionId);
    const rejected = await editorMessages.next("protocol.error");
    assert.equal(rejected.payload.code, "TERMINAL_DISABLED");
    await expectNoMessage(owner);

    const health = await fetch(`${env.baseUrl}/health`);
    assert.equal(health.status, 200);
    owner.close();
    editor.close();
  } finally {
    await env.close();
  }
});

test("shared-terminal messages are routed to the owner or authorized editor by role", { timeout: 20000 }, async () => {
  const env = await setup();
  try {
    const host = await createSession(env.baseUrl);
    const owner = connect(env.wsUrl, host.accessToken);
    const ownerMessages = createMessageQueue(owner);
    await once(owner, "open");
    await ownerMessages.next("session.snapshot");

    const join = await fetch(`${env.baseUrl}/v1/sessions/${host.sessionId}/join`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ displayName: "Terminal editor", inviteToken: host.inviteToken })
    });
    assert.equal(join.status, 201);
    const guest = await join.json();
    const editor = connect(env.wsUrl, guest.accessToken);
    const editorMessages = createMessageQueue(editor);
    await once(editor, "open");
    await editorMessages.next("session.snapshot");
    await ownerMessages.next("session.join");

    const promote = await fetch(`${env.baseUrl}/v1/sessions/${host.sessionId}/participants/${guest.participantId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", authorization: `Bearer ${host.accessToken}` },
      body: JSON.stringify({ role: "editor" })
    });
    assert.equal(promote.status, 200);
    await ownerMessages.next("permission.changed");
    await editorMessages.next("permission.changed");

    const requestId = randomUUID();
    sendEnvelope(editor, "terminal.request", {
      requestId, requestedActions: ["input", "readOutput"], requestedTtlMs: 900_000
    }, host.sessionId);
    const request = await ownerMessages.next("terminal.request");
    assert.equal(request.senderId, guest.participantId);
    assert.equal(request.payload.requestId, requestId);

    const terminalId = "terminal-1";
    const grantId = randomUUID();
    sendEnvelope(owner, "terminal.grant", {
      requestId, terminalId, grantId, recipientParticipantId: guest.participantId,
      actions: ["input", "readOutput"], expiresAt: new Date(Date.now() + 600_000).toISOString()
    }, host.sessionId);
    const grant = await editorMessages.next("terminal.grant");
    assert.equal(grant.senderId, host.participantId);
    assert.equal(grant.payload.grantId, grantId);

    sendEnvelope(editor, "terminal.input", {
      terminalId, grantId, dataBase64: Buffer.from("npm test\r").toString("base64")
    }, host.sessionId);
    const input = await ownerMessages.next("terminal.input");
    assert.equal(input.senderId, guest.participantId);
    assert.equal(input.payload.grantId, grantId);

    sendEnvelope(editor, "terminal.resize", { terminalId, grantId, cols: 120, rows: 40 }, host.sessionId);
    assert.equal((await ownerMessages.next("terminal.resize")).payload.cols, 120);

    sendEnvelope(owner, "terminal.output", {
      terminalId, recipientParticipantId: guest.participantId, sequence: 0,
      dataBase64: Buffer.from("all tests passed\r\n").toString("base64")
    }, host.sessionId);
    assert.equal((await editorMessages.next("terminal.output")).payload.sequence, 0);

    sendEnvelope(editor, "terminal.close", {
      terminalId, grantId, reasonCode: "participant-closed"
    }, host.sessionId);
    assert.equal((await ownerMessages.next("terminal.close")).payload.reasonCode, "participant-closed");

    sendEnvelope(owner, "terminal.exit", {
      terminalId, recipientParticipantId: guest.participantId, exitCode: 0
    }, host.sessionId);
    assert.equal((await editorMessages.next("terminal.exit")).payload.exitCode, 0);

    const demote = await fetch(`${env.baseUrl}/v1/sessions/${host.sessionId}/participants/${guest.participantId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", authorization: `Bearer ${host.accessToken}` },
      body: JSON.stringify({ role: "viewer" })
    });
    assert.equal(demote.status, 200);
    await ownerMessages.next("permission.changed");
    await editorMessages.next("permission.changed");

    sendEnvelope(editor, "terminal.request", {
      requestId: randomUUID(), requestedActions: ["input"], requestedTtlMs: 60_000
    }, host.sessionId);
    const deniedRequest = await editorMessages.next("protocol.error");
    assert.equal(deniedRequest.payload.code, "TERMINAL_ROLE_DENIED");
    await expectNoMessage(owner);

    sendEnvelope(owner, "terminal.output", {
      terminalId, recipientParticipantId: guest.participantId, sequence: 1,
      dataBase64: Buffer.from("must not reach viewer").toString("base64")
    }, host.sessionId);
    const invalidRecipient = await ownerMessages.next("protocol.error");
    assert.equal(invalidRecipient.payload.code, "TERMINAL_RECIPIENT_INVALID");

    sendEnvelope(editor, "terminal.input", {
      terminalId, grantId, dataBase64: Buffer.from("whoami\r").toString("base64")
    }, host.sessionId);
    const deniedInput = await editorMessages.next("protocol.error");
    assert.equal(deniedInput.payload.code, "TERMINAL_ROLE_DENIED");

    owner.close();
    editor.close();
  } finally {
    await env.close();
  }
});

test("revoked participant access immediately closes an established websocket", { timeout: 15000 }, async () => {
  const env = await setup();
  try {
    const host = await createSession(env.baseUrl);
    const owner = connect(env.wsUrl, host.accessToken);
    const ownerSnapshot = nextMessage(owner, "revocation owner snapshot");
    await once(owner, "open");
    await ownerSnapshot;

    const join = await fetch(`${env.baseUrl}/v1/sessions/${host.sessionId}/join`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ displayName: "Will leave", inviteToken: host.inviteToken })
    });
    const guest = await join.json();
    const guestSocket = connect(env.wsUrl, guest.accessToken);
    const guestSnapshot = nextMessage(guestSocket, "revocation guest snapshot");
    await once(guestSocket, "open");
    await guestSnapshot;
    assert.equal((await nextMessage(owner, "revocation guest join")).type, "session.join");
    const ownerMessages = createMessageQueue(owner);

    const closed = once(guestSocket, "close");
    const leave = await fetch(`${env.baseUrl}/v1/sessions/${host.sessionId}/participants/me`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${guest.accessToken}` }
    });
    assert.equal(leave.status, 200);
    const [code] = await closed;
    assert.equal(code, 1008);
    const departure = await ownerMessages.next("session.leave");
    assert.equal(departure.type, "session.leave");
    owner.close();
  } finally {
    await env.close();
  }
});


test("closing a session immediately closes established participant websockets", { timeout: 15000 }, async () => {
  const env = await setup();
  try {
    const host = await createSession(env.baseUrl);
    const owner = connect(env.wsUrl, host.accessToken);
    const ownerSnapshot = nextMessage(owner, "session-close owner snapshot");
    await once(owner, "open");
    await ownerSnapshot;

    const join = await fetch(`${env.baseUrl}/v1/sessions/${host.sessionId}/join`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ displayName: "Session close guest", inviteToken: host.inviteToken })
    });
    assert.equal(join.status, 201);
    const guest = await join.json();
    const guestSocket = connect(env.wsUrl, guest.accessToken);
    const guestSnapshot = nextMessage(guestSocket, "session-close guest snapshot");
    await once(guestSocket, "open");
    await guestSnapshot;

    const closed = once(guestSocket, "close");
    const ownerLeave = await fetch(`${env.baseUrl}/v1/sessions/${host.sessionId}/participants/me`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${host.accessToken}` }
    });
    assert.equal(ownerLeave.status, 200);
    assert.equal((await ownerLeave.json()).status, "closed");
    const [code] = await closed;
    assert.equal(code, 1008);
    owner.close();
  } finally {
    await env.close();
  }
});


test("participant revocation closes sockets across realtime gateways", { timeout: 15000 }, async () => {
  const repository = new InMemorySessionRepository();
  const presenceRepository = new InMemoryPresenceRepository();
  const gatewayA = await setup({ repository, presenceRepository });
  const gatewayB = await setup({ repository, presenceRepository });
  let owner;
  let guestSocket;
  try {
    const host = await createSession(gatewayA.baseUrl);
    owner = connect(gatewayA.wsUrl, host.accessToken);
    const ownerSnapshot = nextMessage(owner, "cross-gateway revocation owner snapshot");
    await once(owner, "open");
    await ownerSnapshot;
    const ownerMessages = createMessageQueue(owner);

    const joined = await fetch(`${gatewayA.baseUrl}/v1/sessions/${host.sessionId}/join`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ displayName: "Remote participant", inviteToken: host.inviteToken })
    });
    assert.equal(joined.status, 201);
    const guest = await joined.json();
    guestSocket = connect(gatewayB.wsUrl, guest.accessToken);
    const guestSnapshot = nextMessage(guestSocket, "cross-gateway revocation guest snapshot");
    await once(guestSocket, "open");
    await guestSnapshot;
    await ownerMessages.next("cross-gateway participant join");

    const closed = once(guestSocket, "close");
    const leave = await fetch(`${gatewayA.baseUrl}/v1/sessions/${host.sessionId}/participants/me`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${guest.accessToken}` }
    });
    assert.equal(leave.status, 200);
    const [code] = await closed;
    assert.equal(code, 1008);
    assert.equal((await ownerMessages.next("cross-gateway participant departure")).type, "session.leave");
  } finally {
    guestSocket?.terminate();
    owner?.terminate();
    await gatewayB.close();
    await gatewayA.close();
  }
});

test("realtime document updates are rate limited per connection", { timeout: 15000 }, async () => {
  const env = await setup({ eventRateLimits: { "document.update": 1 } });
  const source = createSharedDocument();
  try {
    const host = await createSession(env.baseUrl);
    const sender = connect(env.wsUrl, host.accessToken);
    const senderSnapshot = nextMessage(sender, "rate limit sender snapshot");
    await once(sender, "open");
    await senderSnapshot;
    const observer = connect(env.wsUrl, host.accessToken);
    const observerSnapshot = nextMessage(observer, "rate limit observer snapshot");
    await once(observer, "open");
    await observerSnapshot;

    sendEnvelope(sender, "document.open", { documentId: "rate-limit-doc" }, host.sessionId);
    assert.equal((await nextMessage(sender, "rate limit sender document open")).type, "document.sync.response");
    sendEnvelope(observer, "document.open", { documentId: "rate-limit-doc" }, host.sessionId);
    assert.equal((await nextMessage(observer, "rate limit observer document open")).type, "document.sync.response");

    source.getText().insert(0, "first update");
    sendEnvelope(sender, "document.update", {
      documentId: "rate-limit-doc",
      updateBase64: Buffer.from(source.encodeState()).toString("base64"),
      clientSequence: 1
    }, host.sessionId);
    assert.equal((await nextMessage(observer, "first accepted document update")).type, "document.update");

    source.getText().insert(source.getText().length, " second update");
    sendEnvelope(sender, "document.update", {
      documentId: "rate-limit-doc",
      updateBase64: Buffer.from(source.encodeState()).toString("base64"),
      clientSequence: 2
    }, host.sessionId);
    const limited = await nextMessage(sender, "realtime document update rate limit");
    assert.equal(limited.type, "protocol.error");
    assert.equal(limited.payload.code, "RATE_LIMITED");
    await expectNoMessage(observer);
    sender.close();
    observer.close();
  } finally {
    source.destroy();
    await env.close();
  }
});


test("realtime rate limits a participant across separate gateways", { timeout: 15000 }, async () => {
  const repository = new InMemorySessionRepository();
  const documentRepository = new InMemoryDocumentRepository();
  const presenceRepository = new InMemoryPresenceRepository();
  const eventRateLimits = { "document.update": 1 };
  const gatewayA = await setup({ repository, documentRepository, presenceRepository, eventRateLimits });
  const gatewayB = await setup({ repository, documentRepository, presenceRepository, eventRateLimits });
  const source = createSharedDocument();

  try {
    const host = await createSession(gatewayA.baseUrl);
    const sender = connect(gatewayA.wsUrl, host.accessToken);
    const senderSnapshot = nextMessage(sender, "distributed limiter sender snapshot");
    await once(sender, "open");
    await senderSnapshot;

    const observer = connect(gatewayA.wsUrl, host.accessToken);
    const observerSnapshot = nextMessage(observer, "distributed limiter observer snapshot");
    await once(observer, "open");
    await observerSnapshot;

    const remote = connect(gatewayB.wsUrl, host.accessToken);
    const remoteSnapshot = nextMessage(remote, "distributed limiter remote snapshot");
    await once(remote, "open");
    await remoteSnapshot;

    for (const socket of [sender, observer, remote]) {
      sendEnvelope(socket, "document.open", { documentId: "distributed-rate-limit-doc" }, host.sessionId);
      assert.equal((await nextMessage(socket, "distributed limiter document open")).type, "document.sync.response");
    }

    source.getText().insert(0, "accepted on gateway A");
    sendEnvelope(sender, "document.update", {
      documentId: "distributed-rate-limit-doc",
      updateBase64: Buffer.from(source.encodeState()).toString("base64"),
      clientSequence: 1
    }, host.sessionId);
    assert.equal((await nextMessage(observer, "accepted cross-socket update")).type, "document.update");

    source.getText().insert(source.getText().length, " rejected on gateway B");
    sendEnvelope(remote, "document.update", {
      documentId: "distributed-rate-limit-doc",
      updateBase64: Buffer.from(source.encodeState()).toString("base64"),
      clientSequence: 2
    }, host.sessionId);
    const limited = await nextMessage(remote, "cross-gateway rate limit response");
    assert.equal(limited.type, "protocol.error");
    assert.equal(limited.payload.code, "RATE_LIMITED");
    await expectNoMessage(observer);
    sender.close();
    observer.close();
    remote.close();
  } finally {
    source.destroy();
    await gatewayB.close();
    await gatewayA.close();
  }
});


test("realtime enforces a configurable per-session concurrent connection limit", { timeout: 10000 }, async () => {
  const env = await setup({ maxConnectionsPerSession: 1 });
  try {
    const host = await createSession(env.baseUrl);
    const first = connect(env.wsUrl, host.accessToken);
    const firstSnapshot = nextMessage(first, "connection limit snapshot");
    await once(first, "open");
    await firstSnapshot;
    const second = connect(env.wsUrl, host.accessToken);
    second.on("error", () => {});
    const closePromise = once(second, "close");
    await once(second, "open");
    const [code] = await closePromise;
    assert.equal(code, 1013);
    first.close();
  } finally { await env.close(); }
});


test("realtime enforces a configurable gateway-wide connection limit", { timeout: 10000 }, async () => {
  const env = await setup({ maxTotalConnections: 1 });
  try {
    const host = await createSession(env.baseUrl);
    const first = connect(env.wsUrl, host.accessToken);
    const firstSnapshot = nextMessage(first, "gateway limit snapshot");
    await once(first, "open");
    await firstSnapshot;
    const otherSession = await createSession(env.baseUrl);
    const second = connect(env.wsUrl, otherSession.accessToken);
    second.on("error", () => {});
    const closePromise = once(second, "close");
    await once(second, "open");
    const [code] = await closePromise;
    assert.equal(code, 1013);
    first.close();
  } finally { await env.close(); }
});


test("document listener recovery waits for gateway lease cleanup before reopening admission", { timeout: 10000 }, async () => {
  const documentRepository = new InMemoryDocumentRepository();
  const presenceRepository = new InMemoryPresenceRepository();
  const removeGateway = presenceRepository.removeGateway.bind(presenceRepository);
  let releaseCleanup;
  const cleanupGate = new Promise((resolve) => { releaseCleanup = resolve; });
  let signalCleanupStarted;
  const cleanupStarted = new Promise((resolve) => { signalCleanupStarted = resolve; });
  let blockCleanup = true;
  presenceRepository.removeGateway = async (input) => {
    if (blockCleanup) {
      blockCleanup = false;
      signalCleanupStarted();
      await cleanupGate;
    }
    return removeGateway(input);
  };
  let lifecycle;
  documentRepository.subscribe = async (_listener, callbacks) => {
    lifecycle = callbacks;
    return async () => {};
  };
  const env = await setup({ documentRepository, presenceRepository });
  try {
    const host = await createSession(env.baseUrl);
    const first = connect(env.wsUrl, host.accessToken);
    const firstSnapshot = nextMessage(first, "initial snapshot before document listener loss");
    await once(first, "open");
    assert.equal((await firstSnapshot).type, "session.snapshot");

    lifecycle.onDisconnect(new Error("database connection lost"));
    await once(first, "close");
    await cleanupStarted;
    const reconnecting = lifecycle.onReconnect();

    const rejected = connect(env.wsUrl, host.accessToken);
    rejected.on("error", () => {});
    const denied = new Promise((resolve) => {
      rejected.once("unexpected-response", (_request, response) => resolve(response.statusCode));
    });
    assert.equal(await denied, 503);
    rejected.terminate();

    releaseCleanup();
    await reconnecting;
    const recovered = connect(env.wsUrl, host.accessToken);
    const recoveredSnapshot = nextMessage(recovered, "snapshot after document listener recovery");
    await once(recovered, "open");
    assert.equal((await recoveredSnapshot).type, "session.snapshot");
    recovered.close();
  } finally {
    releaseCleanup();
    await env.close();
  }
});


test("presence listener recovery waits for gateway lease cleanup before reopening admission", { timeout: 10000 }, async () => {
  const presenceRepository = new InMemoryPresenceRepository();
  const removeGateway = presenceRepository.removeGateway.bind(presenceRepository);
  let releaseCleanup;
  const cleanupGate = new Promise((resolve) => { releaseCleanup = resolve; });
  let blockCleanup = true;
  presenceRepository.removeGateway = async (input) => {
    if (blockCleanup) {
      blockCleanup = false;
      await cleanupGate;
    }
    return removeGateway(input);
  };
  let lifecycle;
  presenceRepository.subscribe = async (_listener, callbacks) => {
    lifecycle = callbacks;
    return async () => {};
  };
  const env = await setup({ presenceRepository });
  try {
    const host = await createSession(env.baseUrl);
    const first = connect(env.wsUrl, host.accessToken);
    const firstSnapshot = nextMessage(first, "initial presence-listener snapshot");
    await once(first, "open");
    assert.equal((await firstSnapshot).type, "session.snapshot");

    lifecycle.onDisconnect(new Error("PostgreSQL LISTEN connection lost"));
    await once(first, "close");
    const reconnecting = lifecycle.onReconnect();

    const rejected = connect(env.wsUrl, host.accessToken);
    rejected.on("error", () => {});
    const denied = new Promise((resolve) => {
      rejected.once("unexpected-response", (_request, response) => resolve(response.statusCode));
    });
    assert.equal(await denied, 503);
    rejected.terminate();

    releaseCleanup();
    await reconnecting;
    const recovered = connect(env.wsUrl, host.accessToken);
    const recoveredSnapshot = nextMessage(recovered, "snapshot after presence listener recovery");
    await once(recovered, "open");
    assert.equal((await recoveredSnapshot).type, "session.snapshot");
    recovered.close();
  } finally {
    releaseCleanup();
    await env.close();
  }
});


test("presence listener recovery serializes lease cleanup before admitting new connections", { timeout: 10000 }, async () => {
  const presenceRepository = new InMemoryPresenceRepository();
  const removeGateway = presenceRepository.removeGateway.bind(presenceRepository);
  const joinPresence = presenceRepository.joinPresence.bind(presenceRepository);
  let removeCalls = 0;
  let joinCalls = 0;
  let releaseRecoveryCleanup;
  const recoveryCleanupGate = new Promise((resolve) => { releaseRecoveryCleanup = resolve; });
  let signalRecoveryCleanupStarted;
  const recoveryCleanupStarted = new Promise((resolve) => { signalRecoveryCleanupStarted = resolve; });
  presenceRepository.removeGateway = async (input) => {
    removeCalls += 1;
    if (removeCalls === 2) {
      signalRecoveryCleanupStarted();
      await recoveryCleanupGate;
    }
    return removeGateway(input);
  };
  presenceRepository.joinPresence = async (input) => {
    joinCalls += 1;
    return joinPresence(input);
  };
  let lifecycle;
  presenceRepository.subscribe = async (_listener, callbacks) => {
    lifecycle = callbacks;
    return async () => {};
  };
  const env = await setup({ presenceRepository });
  try {
    const host = await createSession(env.baseUrl);
    const first = connect(env.wsUrl, host.accessToken);
    const firstSnapshot = nextMessage(first, "initial snapshot before serialized recovery");
    await once(first, "open");
    assert.equal((await firstSnapshot).type, "session.snapshot");

    lifecycle.onDisconnect(new Error("presence listener temporarily unavailable"));
    await once(first, "close");
    const reconnecting = lifecycle.onReconnect();
    await recoveryCleanupStarted;

    const second = connect(env.wsUrl, host.accessToken);
    const secondSnapshot = nextMessage(second, "snapshot after serialized recovery");
    await once(second, "open");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(joinCalls, 1, "new presence registration must wait behind gateway lease cleanup");

    releaseRecoveryCleanup();
    await reconnecting;
    assert.equal((await secondSnapshot).type, "session.snapshot");
    assert.equal(joinCalls, 2);
    second.close();
  } finally {
    releaseRecoveryCleanup();
    await env.close();
  }
});


test("PostgreSQL listener disconnect callbacks expose and await gateway cleanup", { timeout: 10000 }, async () => {
  const documentRepository = new InMemoryDocumentRepository();
  const presenceRepository = new InMemoryPresenceRepository();
  let documentLifecycle;
  let presenceLifecycle;
  let removeCalls = 0;
  const removeGateway = presenceRepository.removeGateway.bind(presenceRepository);
  presenceRepository.removeGateway = async (input) => {
    removeCalls += 1;
    return removeGateway(input);
  };
  documentRepository.subscribe = async (_listener, callbacks) => {
    documentLifecycle = callbacks;
    return async () => {};
  };
  presenceRepository.subscribe = async (_listener, callbacks) => {
    presenceLifecycle = callbacks;
    return async () => {};
  };
  const env = await setup({ documentRepository, presenceRepository });
  try {
    const documentCleanup = documentLifecycle.onDisconnect(new Error("document LISTEN disconnected"));
    const presenceCleanup = presenceLifecycle.onDisconnect(new Error("presence LISTEN disconnected"));
    assert.equal(typeof documentCleanup?.then, "function");
    assert.equal(typeof presenceCleanup?.then, "function");
    await Promise.all([documentCleanup, presenceCleanup]);
    assert.equal(removeCalls, 2, "both listener losses must complete their serialized cleanup");
  } finally {
    await env.close();
  }
});


test("presence snapshots and participant transitions synchronize across gateways", { timeout: 15000 }, async () => {
  const repository = new InMemorySessionRepository();
  const presenceRepository = new InMemoryPresenceRepository();
  const gatewayA = await setup({ repository, presenceRepository });
  const gatewayB = await setup({ repository, presenceRepository });
  try {
    const host = await createSession(gatewayA.baseUrl);
    const owner = connect(gatewayA.wsUrl, host.accessToken);
    const ownerSnapshot = nextMessage(owner, "owner initial snapshot");
    await once(owner, "open");
    assert.equal((await ownerSnapshot).type, "session.snapshot");

    const joinResponse = await fetch(`${gatewayA.baseUrl}/v1/sessions/${host.sessionId}/join`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ displayName: "Remote guest", inviteToken: host.inviteToken })
    });
    assert.equal(joinResponse.status, 201);
    const guest = await joinResponse.json();

    const ownerJoin = nextMessage(owner, "cross-gateway participant join");
    const guestOne = connect(gatewayB.wsUrl, guest.accessToken);
    const guestOneSnapshot = nextMessage(guestOne, "remote guest snapshot");
    await once(guestOne, "open");
    const snapshotOne = await guestOneSnapshot;
    assert.equal(snapshotOne.type, "session.snapshot");
    assert.deepEqual(snapshotOne.participants.map((item) => item.participantId).sort(), [
      host.participantId, guest.participantId
    ].sort());
    const joinEvent = await ownerJoin;
    assert.equal(joinEvent.type, "session.join");
    assert.equal(joinEvent.payload.participantId, guest.participantId);

    const guestTwo = connect(gatewayB.wsUrl, guest.accessToken);
    const guestTwoSnapshot = nextMessage(guestTwo, "second connection snapshot");
    await once(guestTwo, "open");
    const snapshotTwo = await guestTwoSnapshot;
    const guestPresence = snapshotTwo.participants.find((item) => item.participantId === guest.participantId);
    assert.equal(guestPresence.connections, 2);

    guestOne.close();
    guestTwo.close();
    const leaveEvent = await nextMessage(owner, "cross-gateway participant leave");
    assert.equal(leaveEvent.type, "session.leave");
    assert.equal(leaveEvent.senderId, guest.participantId);
    owner.close();
  } finally {
    await gatewayB.close();
    await gatewayA.close();
  }
});


test("global connection admission is enforced across separate realtime gateways", { timeout: 15000 }, async () => {
  const repository = new InMemorySessionRepository();
  const presenceRepository = new InMemoryPresenceRepository();
  const gatewayA = await setup({
    repository, presenceRepository, maxConnectionsPerSession: 10, maxTotalConnections: 1
  });
  const gatewayB = await setup({
    repository, presenceRepository, maxConnectionsPerSession: 10, maxTotalConnections: 1
  });
  let first;
  let rejected;
  try {
    const firstSession = await createSession(gatewayA.baseUrl);
    first = connect(gatewayA.wsUrl, firstSession.accessToken);
    const firstSnapshot = nextMessage(first, "global admission first gateway snapshot");
    await once(first, "open");
    assert.equal((await firstSnapshot).type, "session.snapshot");

    const secondSession = await createSession(gatewayA.baseUrl);
    rejected = connect(gatewayB.wsUrl, secondSession.accessToken);
    const closePromise = once(rejected, "close");
    await once(rejected, "open");
    const [code, reason] = await closePromise;
    assert.equal(code, 1013);
    assert.equal(reason.toString(), "Global connection limit reached.");
  } finally {
    rejected?.terminate();
    first?.terminate();
    await gatewayB.close();
    await gatewayA.close();
  }
});


test("realtime gateway fails closed while PostgreSQL presence notifications are disconnected", { timeout: 10000 }, async () => {
  const presenceRepository = new InMemoryPresenceRepository();
  let lifecycle;
  presenceRepository.subscribe = async (_listener, callbacks) => {
    lifecycle = callbacks;
    return async () => {};
  };
  const env = await setup({ presenceRepository });
  try {
    const host = await createSession(env.baseUrl);
    const first = connect(env.wsUrl, host.accessToken);
    const firstSnapshot = nextMessage(first, "initial snapshot before presence listener loss");
    await once(first, "open");
    assert.equal((await firstSnapshot).type, "session.snapshot");

    lifecycle.onDisconnect(new Error("presence listener connection lost"));
    await once(first, "close");

    const rejected = connect(env.wsUrl, host.accessToken);
    rejected.on("error", () => {});
    const denied = new Promise((resolve) => {
      rejected.once("unexpected-response", (_request, response) => resolve(response.statusCode));
    });
    assert.equal(await denied, 503);
    rejected.terminate();

    await lifecycle.onReconnect();
    const recovered = connect(env.wsUrl, host.accessToken);
    const recoveredSnapshot = nextMessage(recovered, "snapshot after presence listener recovery");
    await once(recovered, "open");
    assert.equal((await recoveredSnapshot).type, "session.snapshot");
    recovered.close();
  } finally {
    await env.close();
  }
});


test("realtime startup releases a healthy document listener when presence listener setup fails", async () => {
  const repository = new InMemorySessionRepository();
  const documentRepository = new InMemoryDocumentRepository();
  const presenceRepository = new InMemoryPresenceRepository();
  let documentListenerReleased = false;
  documentRepository.subscribe = async () => async () => { documentListenerReleased = true; };
  presenceRepository.subscribe = async () => { throw new Error("presence listener unavailable"); };
  const server = createCollaborationServer({ repository });
  const realtime = attachRealtime(server, { repository, documentRepository, presenceRepository });

  await assert.rejects(realtime.ready, /presence listener unavailable/);
  await realtime.close();
  assert.equal(documentListenerReleased, true);
});


test("document awareness updates and removals synchronize across realtime gateways", { timeout: 15000 }, async () => {
  const repository = new InMemorySessionRepository();
  const documentRepository = new InMemoryDocumentRepository();
  const presenceRepository = new InMemoryPresenceRepository();
  const gatewayA = await setup({ repository, documentRepository, presenceRepository });
  const gatewayB = await setup({ repository, documentRepository, presenceRepository });

  try {
    const host = await createSession(gatewayA.baseUrl);
    const owner = connect(gatewayA.wsUrl, host.accessToken);
    const ownerQueue = createMessageQueue(owner);
    await once(owner, "open");
    assert.equal((await ownerQueue.next("session.snapshot")).type, "session.snapshot");

    const join = await fetch(`${gatewayA.baseUrl}/v1/sessions/${host.sessionId}/join`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ displayName: "Remote editor", inviteToken: host.inviteToken })
    });
    assert.equal(join.status, 201);
    const guest = await join.json();

    const ownerSecondConnection = connect(gatewayB.wsUrl, host.accessToken);
    const ownerSecondQueue = createMessageQueue(ownerSecondConnection);
    await once(ownerSecondConnection, "open");
    assert.equal((await ownerSecondQueue.next("session.snapshot")).type, "session.snapshot");

    const remote = connect(gatewayB.wsUrl, guest.accessToken);
    const remoteQueue = createMessageQueue(remote);
    await once(remote, "open");
    assert.equal((await remoteQueue.next("session.snapshot")).type, "session.snapshot");

    sendEnvelope(owner, "document.open", { documentId: "shared-editor.ts" }, host.sessionId);
    assert.equal((await ownerQueue.next("document.sync.response")).type, "document.sync.response");
    sendEnvelope(ownerSecondConnection, "document.open", { documentId: "shared-editor.ts" }, host.sessionId);
    assert.equal((await ownerSecondQueue.next("document.sync.response")).type, "document.sync.response");
    sendEnvelope(remote, "document.open", { documentId: "shared-editor.ts" }, host.sessionId);
    assert.equal((await remoteQueue.next("document.sync.response")).type, "document.sync.response");

    const firstState = { cursor: { line: 4, character: 9 } };
    sendEnvelope(owner, "document.awareness", {
      documentId: "shared-editor.ts", state: firstState
    }, host.sessionId);
    const firstUpdate = await remoteQueue.next("document.awareness");
    assert.equal(firstUpdate.senderId, host.participantId);
    assert.deepEqual(firstUpdate.payload.state, firstState);

    const secondState = {
      cursor: { line: 8, character: 2 },
      selection: { anchorLine: 7, anchorCharacter: 1, activeLine: 8, activeCharacter: 2 }
    };
    sendEnvelope(ownerSecondConnection, "document.awareness", {
      documentId: "shared-editor.ts", state: secondState
    }, host.sessionId);
    const secondUpdate = await remoteQueue.next("document.awareness");
    assert.deepEqual(secondUpdate.payload.state, secondState);

    sendEnvelope(owner, "document.close", { documentId: "shared-editor.ts" }, host.sessionId);
    await expectNoMessage(remote, 200);
    sendEnvelope(ownerSecondConnection, "document.close", { documentId: "shared-editor.ts" }, host.sessionId);
    const removed = await remoteQueue.next("document.awareness.remove");
    assert.equal(removed.payload.documentId, "shared-editor.ts");
    assert.equal(removed.payload.participantId, host.participantId);

    owner.close();
    ownerSecondConnection.close();
    remote.close();
  } finally {
    await gatewayB.close();
    await gatewayA.close();
  }
});


test("realtime rejects client attempts to forge server-sequenced document updates", { timeout: 10000 }, async () => {
  const env = await setup();
  try {
    const host = await createSession(env.baseUrl);
    const socket = connect(env.wsUrl, host.accessToken);
    const queue = createMessageQueue(socket);
    await once(socket, "open");
    assert.equal((await queue.next("session.snapshot")).type, "session.snapshot");

    const closed = once(socket, "close");
    socket.send(JSON.stringify(createEnvelope({
      type: "document.update",
      sessionId: host.sessionId,
      senderId: "server",
      payload: {
        documentId: "forged-update.ts",
        updateBase64: Buffer.from([1, 2, 3]).toString("base64"),
        serverSequence: 1
      }
    })));
    const [code] = await closed;
    assert.equal(code, 1008);
  } finally {
    await env.close();
  }
});


test("presence activity updates and cursor metadata synchronize across realtime gateways", { timeout: 15000 }, async () => {
  const repository = new InMemorySessionRepository();
  const documentRepository = new InMemoryDocumentRepository();
  const presenceRepository = new InMemoryPresenceRepository();
  const gatewayA = await setup({ repository, documentRepository, presenceRepository });
  const gatewayB = await setup({ repository, documentRepository, presenceRepository });

  try {
    const host = await createSession(gatewayA.baseUrl);
    const owner = connect(gatewayA.wsUrl, host.accessToken);
    const ownerQueue = createMessageQueue(owner);
    await once(owner, "open");
    assert.equal((await ownerQueue.next("session.snapshot")).type, "session.snapshot");

    const join = await fetch(`${gatewayA.baseUrl}/v1/sessions/${host.sessionId}/join`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ displayName: "Remote viewer", inviteToken: host.inviteToken })
    });
    assert.equal(join.status, 201);
    const guest = await join.json();

    const remote = connect(gatewayB.wsUrl, guest.accessToken);
    const remoteQueue = createMessageQueue(remote);
    await once(remote, "open");
    const snapshot = await remoteQueue.next("session.snapshot");
    assert.equal(snapshot.participants.find((item) => item.participantId === host.participantId).state, "active");

    const cursor = {
      documentUri: "file:///workspace/src/main.ts",
      line: 17,
      character: 6
    };
    owner.send(JSON.stringify(createEnvelope({
      type: "presence.update",
      sessionId: host.sessionId,
      senderId: host.participantId,
      payload: { state: "idle", cursor }
    })));

    const update = await remoteQueue.next("presence.update");
    assert.equal(update.senderId, host.participantId);
    assert.deepEqual(update.payload, { state: "idle", cursor });

    owner.close();
    const leave = await remoteQueue.next("session.leave");
    assert.equal(leave.senderId, host.participantId);
    remote.close();
  } finally {
    await gatewayB.close();
    await gatewayA.close();
  }
});


test("participant realtime rate limits are shared across gateway connections", { timeout: 15000 }, async () => {
  const repository = new InMemorySessionRepository();
  const documentRepository = new InMemoryDocumentRepository();
  const presenceRepository = new InMemoryPresenceRepository();
  const eventRateLimits = { "presence.update": 1 };
  const gatewayA = await setup({ repository, documentRepository, presenceRepository, eventRateLimits });
  const gatewayB = await setup({ repository, documentRepository, presenceRepository, eventRateLimits });

  try {
    const host = await createSession(gatewayA.baseUrl);
    const first = connect(gatewayA.wsUrl, host.accessToken);
    const firstQueue = createMessageQueue(first);
    const second = connect(gatewayB.wsUrl, host.accessToken);
    const secondQueue = createMessageQueue(second);
    await Promise.all([once(first, "open"), once(second, "open")]);
    await Promise.all([
      firstQueue.next("session.snapshot"),
      secondQueue.next("session.snapshot")
    ]);

    first.send(JSON.stringify(createEnvelope({
      type: "presence.update",
      sessionId: host.sessionId,
      senderId: host.participantId,
      payload: { state: "idle" }
    })));
    const synchronized = await secondQueue.next("presence.update");
    assert.equal(synchronized.payload.state, "idle");

    second.send(JSON.stringify(createEnvelope({
      type: "presence.update",
      sessionId: host.sessionId,
      senderId: host.participantId,
      payload: { state: "focused" }
    })));
    const rejected = await secondQueue.next("protocol.error");
    assert.equal(rejected.payload.code, "RATE_LIMITED");
  } finally {
    await gatewayB.close();
    await gatewayA.close();
  }
});


test("session connection admission is enforced across separate realtime gateways", { timeout: 15000 }, async () => {
  const repository = new InMemorySessionRepository();
  const presenceRepository = new InMemoryPresenceRepository();
  const gatewayA = await setup({
    repository, presenceRepository, maxConnectionsPerSession: 1, maxTotalConnections: 10
  });
  const gatewayB = await setup({
    repository, presenceRepository, maxConnectionsPerSession: 1, maxTotalConnections: 10
  });
  let owner;
  let rejected;
  try {
    const host = await createSession(gatewayA.baseUrl);
    owner = connect(gatewayA.wsUrl, host.accessToken);
    const ownerSnapshot = nextMessage(owner, "owner snapshot");
    await once(owner, "open");
    assert.equal((await ownerSnapshot).type, "session.snapshot");

    const guestResponse = await fetch(`${gatewayA.baseUrl}/v1/sessions/${host.sessionId}/join`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ displayName: "Second gateway", inviteToken: host.inviteToken })
    });
    assert.equal(guestResponse.status, 201);
    const guest = await guestResponse.json();
    rejected = connect(gatewayB.wsUrl, guest.accessToken);
    const closePromise = once(rejected, "close");
    await once(rejected, "open");
    const [code, reason] = await closePromise;
    assert.equal(code, 1013);
    assert.equal(reason.toString(), "Session connection limit reached.");
  } finally {
    rejected?.terminate();
    owner?.terminate();
    await gatewayB.close();
    await gatewayA.close();
  }
});



test("participant role changes are broadcast to sockets on every realtime gateway", { timeout: 15000 }, async () => {
  const repository = new InMemorySessionRepository();
  const presenceRepository = new InMemoryPresenceRepository();
  const gatewayA = await setup({ repository, presenceRepository });
  const gatewayB = await setup({ repository, presenceRepository });
  let owner;
  let guestSocket;
  try {
    const host = await createSession(gatewayA.baseUrl);
    owner = connect(gatewayA.wsUrl, host.accessToken);
    const ownerSnapshot = nextMessage(owner, "permission fan-out owner snapshot");
    await once(owner, "open");
    assert.equal((await ownerSnapshot).type, "session.snapshot");

    const joinResponse = await fetch(`${gatewayA.baseUrl}/v1/sessions/${host.sessionId}/join`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ displayName: "Role target", inviteToken: host.inviteToken })
    });
    assert.equal(joinResponse.status, 201);
    const guest = await joinResponse.json();

    const ownerJoinEvent = nextMessage(owner, "permission fan-out guest join");
    guestSocket = connect(gatewayB.wsUrl, guest.accessToken);
    const guestSnapshot = nextMessage(guestSocket, "permission fan-out guest snapshot");
    await once(guestSocket, "open");
    assert.equal((await guestSnapshot).type, "session.snapshot");
    assert.equal((await ownerJoinEvent).type, "session.join");

    const ownerPermissionChange = nextMessage(owner, "owner permission change event");
    const guestPermissionChange = nextMessage(guestSocket, "guest permission change event");
    const response = await fetch(`${gatewayA.baseUrl}/v1/sessions/${host.sessionId}/participants/${guest.participantId}`, {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${host.accessToken}`
      },
      body: JSON.stringify({ role: "editor" })
    });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.session.participants.find((item) => item.id === guest.participantId).role, "editor");

    const [ownerEvent, guestEvent] = await Promise.all([ownerPermissionChange, guestPermissionChange]);
    for (const event of [ownerEvent, guestEvent]) {
      assert.equal(event.type, "permission.changed");
      assert.equal(event.senderId, "server");
      assert.deepEqual(event.payload, { participantId: guest.participantId, role: "editor" });
    }
  } finally {
    guestSocket?.terminate();
    owner?.terminate();
    await gatewayB.close();
    await gatewayA.close();
  }
});

test("realtime gateway uses the durable event transport as its sole cross-gateway event source", async () => {
  const lifecycle = [];
  let subscription;
  let transportClosed = false;
  const eventTransport = {
    async captureCursor() {
      lifecycle.push("capture");
      return "1733500000000-9";
    },
    async subscribe(input) {
      lifecycle.push("subscribe");
      subscription = input;
      await input.onReady?.();
      return async () => { lifecycle.push("unsubscribe"); };
    },
    async close() { transportClosed = true; }
  };
  const gatewayId = randomUUID();
  const presenceRepository = new InMemoryPresenceRepository();
  const originalExpire = presenceRepository.expireLeases.bind(presenceRepository);
  presenceRepository.expireLeases = async (...args) => {
    lifecycle.push("reconcile");
    return originalExpire(...args);
  };
  const app = await setup({ eventTransport, presenceRepository, gatewayId });
  try {
    assert.deepEqual(lifecycle.slice(0, 3), ["capture", "reconcile", "subscribe"]);
    assert.equal(subscription.consumerId, gatewayId);
    assert.equal(subscription.cursor, "1733500000000-9");
    await subscription.onEvent({
      eventId: "event-unknown",
      type: "unrecognized.event",
      aggregateId: "aggregate-a",
      sequence: 1,
      payload: {}
    });
  } finally {
    await app.close();
  }
  assert.equal(transportClosed, true);
  assert.ok(lifecycle.includes("unsubscribe"));
});

test("outbox dispatch endpoint requires a bearer secret and returns dispatch results", async () => {
  const secret = "dispatch-secret-".repeat(3);
  let dispatchCalls = 0;
  const server = createCollaborationServer({
    outboxDispatchSecret: secret,
    onOutboxDispatch: async () => {
      dispatchCalls += 1;
      return { claimed: 2, published: 2, retried: 0, deadLettered: 0, leaseLost: 0 };
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  const url = `http://127.0.0.1:${address.port}/internal/outbox/dispatch`;
  try {
    const denied = await fetch(url);
    assert.equal(denied.status, 401);
    assert.equal(dispatchCalls, 0);

    const allowed = await fetch(url, {
      headers: { authorization: `Bearer ${secret}` }
    });
    assert.equal(allowed.status, 200);
    assert.deepEqual(await allowed.json(), {
      status: "ok", claimed: 2, published: 2, retried: 0, deadLettered: 0, leaseLost: 0
    });
    assert.equal(dispatchCalls, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("outbox dispatch queue accepts a later trigger after a failed dispatch", async () => {
  let calls = 0;
  let signalFirstAttempt;
  const firstAttempt = new Promise((resolve) => { signalFirstAttempt = resolve; });
  let signalRetry;
  const retryAttempt = new Promise((resolve) => { signalRetry = resolve; });
  const dispatchOutbox = async () => {
    calls += 1;
    if (calls === 1) {
      signalFirstAttempt();
      throw new Error("temporary outbox transport failure");
    }
    signalRetry();
    return { claimed: 1, published: 1, retried: 0, deadLettered: 0, leaseLost: 0 };
  };
  const env = await setup({ dispatchOutbox });
  let socket;
  try {
    await firstAttempt;
    const host = await createSession(env.baseUrl);
    socket = connect(env.wsUrl, host.accessToken);
    await once(socket, "open");
    await nextMessage(socket, "outbox retry host snapshot");
    await retryAttempt;
    assert.equal(calls, 2,
      "a rejected dispatch must not leave the serialized dispatch queue permanently rejected");
  } finally {
    socket?.terminate();
    await env.close();
  }
});

test("realtime gateway opportunistically dispatches outbox after presence joins", async () => {
  let calls = 0;
  const waiters = [];
  const waitForDispatch = () => new Promise((resolve) => waiters.push(resolve));
  const dispatchOutbox = async () => {
    calls += 1;
    waiters.shift()?.();
    return { claimed: 0, published: 0, retried: 0, deadLettered: 0, leaseLost: 0 };
  };
  const initialDispatch = waitForDispatch();
  const env = await setup({ dispatchOutbox });
  try {
    await initialDispatch;
    calls = 0;
    const nextDispatch = waitForDispatch();
    const host = await createSession(env.baseUrl);
    const socket = connect(env.wsUrl, host.accessToken);
    const snapshot = nextMessage(socket, "outbox dispatch host snapshot");
    await once(socket, "open");
    await snapshot;
    await nextDispatch;
    assert.ok(calls >= 1);
    socket.close();
  } finally {
    await env.close();
  }
});

test("document open reconciles a commit racing with cross-gateway replica registration", { timeout: 20000 }, async () => {
  const base = new InMemoryDocumentRepository();
  const listeners = new Set();
  let resolveDurableWrite;
  const durableWrite = new Promise((resolve) => { resolveDurableWrite = resolve; });
  const sharedRepository = {
    ensureDocument: (input) => base.ensureDocument(input),
    getDocumentSnapshot: (input) => base.getDocumentSnapshot(input),
    getDocumentState: (input) => base.getDocumentState(input),
    getUpdates: (input) => base.getUpdates(input),
    compactDocument: (input) => base.compactDocument(input),
    storeSnapshot: (input) => base.storeSnapshot(input),
    subscribe: async (listener) => {
      listeners.add(listener);
      return async () => listeners.delete(listener);
    },
    appendUpdate: async (input) => {
      const result = await base.appendUpdate(input);
      if (result.stored) {
        resolveDurableWrite(result);
        for (const listener of listeners) {
          void listener({
            sessionId: input.sessionId, documentId: input.documentId, sequence: result.sequence
          });
        }
      }
      return result;
    }
  };

  let releaseSecondRead;
  let signalSecondRead;
  const secondReadStarted = new Promise((resolve) => { signalSecondRead = resolve; });
  const secondReadGate = new Promise((resolve) => { releaseSecondRead = resolve; });
  let remoteReadCount = 0;
  const delayedRepository = {
    ...sharedRepository,
    getDocumentState: async (input) => {
      remoteReadCount += 1;
      if (remoteReadCount === 2) {
        signalSecondRead();
        await secondReadGate;
      }
      return sharedRepository.getDocumentState(input);
    }
  };

  const repository = new InMemorySessionRepository();
  const presenceRepository = new InMemoryPresenceRepository();
  const gatewayA = await setup({ repository, documentRepository: sharedRepository, presenceRepository });
  const gatewayB = await setup({ repository, documentRepository: delayedRepository, presenceRepository });
  const source = createSharedDocument();
  let replica;
  try {
    const host = await createSession(gatewayA.baseUrl);
    const owner = connect(gatewayA.wsUrl, host.accessToken);
    const ownerSnapshot = nextMessage(owner, "race owner session snapshot");
    await once(owner, "open");
    await ownerSnapshot;

    const remote = connect(gatewayB.wsUrl, host.accessToken);
    const remoteSnapshot = nextMessage(remote, "race remote session snapshot");
    await once(remote, "open");
    await remoteSnapshot;

    sendEnvelope(owner, "document.open", { documentId: "cross-gateway-race" }, host.sessionId);
    assert.equal((await nextMessage(owner, "race owner initial document sync")).type, "document.sync.response");

    sendEnvelope(remote, "document.open", { documentId: "cross-gateway-race" }, host.sessionId);
    await secondReadStarted;

    source.getText().insert(0, "committed during remote open");
    sendEnvelope(owner, "document.update", {
      documentId: "cross-gateway-race",
      clientSequence: 1,
      updateBase64: Buffer.from(source.encodeState()).toString("base64")
    }, host.sessionId);
    const committed = await durableWrite;
    assert.equal(committed.sequence, 1);

    releaseSecondRead();
    const initialSync = await nextMessage(remote, "race remote reconciled sync");
    assert.equal(initialSync.type, "document.sync.response");
    replica = createSharedDocument();
    replica.applyUpdate(new Uint8Array(Buffer.from(initialSync.payload.updateBase64, "base64")));
    assert.equal(replica.getText().toString(), "committed during remote open");

    owner.close();
    remote.close();
  } finally {
    releaseSecondRead();
    source.destroy();
    replica?.destroy();
    await gatewayB.close();
    await gatewayA.close();
  }
});



test("durable transport recovery retries failed gateway lease cleanup before becoming healthy", async () => {
  const presenceRepository = new InMemoryPresenceRepository();
  const originalRemoveGateway = presenceRepository.removeGateway.bind(presenceRepository);
  let attempts = 0;
  presenceRepository.removeGateway = async (input) => {
    attempts += 1;
    if (attempts === 1) throw new Error("temporary PostgreSQL failure");
    return originalRemoveGateway(input);
  };
  let subscription;
  const eventTransport = {
    async captureCursor() { return "1733500000000-6"; },
    async subscribe(input) {
      subscription = input;
      await input.onReady?.();
      return async () => {};
    },
    async close() {}
  };
  const env = await setup({ presenceRepository, eventTransport });
  try {
    await assert.rejects(subscription.onError(), /temporary PostgreSQL failure/);
    assert.equal(attempts, 1);
    await assert.rejects(subscription.onReady(), /temporary PostgreSQL failure/,
      "a successful stream poll must not reopen a gateway with stale leases");
    assert.equal(attempts, 1);
    await subscription.onError();
    assert.equal(attempts, 2);
    await subscription.onReady();
    assert.equal(attempts, 2);
  } finally {
    await env.close();
  }
});

test("durable transport recovery waits for gateway lease cleanup before becoming healthy", async () => {
  const presenceRepository = new InMemoryPresenceRepository();
  const originalRemoveGateway = presenceRepository.removeGateway.bind(presenceRepository);
  let signalCleanupStarted;
  const cleanupStarted = new Promise((resolve) => { signalCleanupStarted = resolve; });
  let releaseCleanup;
  const cleanupGate = new Promise((resolve) => { releaseCleanup = resolve; });
  presenceRepository.removeGateway = async (input) => {
    signalCleanupStarted();
    await cleanupGate;
    return originalRemoveGateway(input);
  };
  let subscription;
  const eventTransport = {
    async captureCursor() { return "1733500000000-5"; },
    async subscribe(input) {
      subscription = input;
      await input.onReady?.();
      return async () => {};
    },
    async close() {}
  };
  const env = await setup({ presenceRepository, eventTransport });
  try {
    let recoverySettled = false;
    const recovery = subscription.onError().then(() => { recoverySettled = true; });
    await cleanupStarted;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(recoverySettled, false,
      "durable recovery must await gateway lease cleanup");
    releaseCleanup();
    await recovery;
    assert.equal(recoverySettled, true);
    await subscription.onReady?.();
  } finally {
    releaseCleanup();
    await env.close();
  }
});

test("event-stream gap recovery disconnects stale replicas and restores compacted state plus later updates", { timeout: 20000 }, async () => {
  const repository = new InMemorySessionRepository();
  const documentRepository = new InMemoryDocumentRepository();
  const presenceRepository = new InMemoryPresenceRepository();
  let subscription;
  let transportClosed = false;
  const eventTransport = {
    async captureCursor() { return "1733500000000-5"; },
    async subscribe(input) {
      subscription = input;
      await input.onReady?.();
      return async () => {};
    },
    async close() { transportClosed = true; }
  };
  const env = await setup({ repository, documentRepository, presenceRepository, eventTransport });
  const source = createSharedDocument();
  let replica;
  try {
    const host = await createSession(env.baseUrl);
    const owner = connect(env.wsUrl, host.accessToken);
    const ownerQueue = createMessageQueue(owner);
    await once(owner, "open");
    assert.equal((await ownerQueue.next("session.snapshot")).type, "session.snapshot");

    sendEnvelope(owner, "document.open", { documentId: "event-gap-document" }, host.sessionId);
    assert.equal((await ownerQueue.next("document.sync.response")).type, "document.sync.response");

    source.getText().insert(0, "state preserved in snapshot");
    const first = await documentRepository.appendUpdate({
      sessionId: host.sessionId,
      documentId: "event-gap-document",
      updateId: "gap-recovery-snapshot",
      update: source.encodeState()
    });
    assert.equal(first.sequence, 1);
    assert.deepEqual(await documentRepository.compactDocument({
      sessionId: host.sessionId,
      documentId: "event-gap-document",
      snapshot: source.encodeState(),
      throughSequence: first.sequence
    }), { compacted: true, removedUpdates: 1, sequence: 1 });

    source.getText().insert(source.getText().length, " + journal tail");
    const tail = await documentRepository.appendUpdate({
      sessionId: host.sessionId,
      documentId: "event-gap-document",
      updateId: "gap-recovery-tail",
      update: source.encodeState()
    });
    assert.equal(tail.sequence, 2);
    assert.deepEqual(await documentRepository.getUpdates({
      sessionId: host.sessionId, documentId: "event-gap-document"
    }).then((updates) => updates.map((item) => item.sequence)), [2]);

    const oldSocketClosed = once(owner, "close");
    const recoveredCursor = await subscription.onGap({
      cursor: "1733500000000-5",
      oldestId: "1733500000000-9",
      captureCursor: async () => "1733500000000-10"
    });
    assert.equal(recoveredCursor, "1733500000000-10");
    await subscription.onReady?.();
    await oldSocketClosed;

    const reconnected = connect(env.wsUrl, host.accessToken);
    const reconnectQueue = createMessageQueue(reconnected);
    await once(reconnected, "open");
    assert.equal((await reconnectQueue.next("session.snapshot")).type, "session.snapshot");
    sendEnvelope(reconnected, "document.open", { documentId: "event-gap-document" }, host.sessionId);
    const restored = await reconnectQueue.next("document.sync.response");
    assert.equal(restored.type, "document.sync.response");
    replica = createSharedDocument();
    replica.applyUpdate(new Uint8Array(Buffer.from(restored.payload.updateBase64, "base64")));
    assert.equal(replica.getText().toString(), "state preserved in snapshot + journal tail");

    reconnected.close();
  } finally {
    source.destroy();
    replica?.destroy();
    await env.close();
  }
});

test("failed committed-event fan-out evicts stale cached replicas before reconnect", { timeout: 20000 }, async () => {
  const repository = new InMemorySessionRepository();
  const baseDocuments = new InMemoryDocumentRepository();
  const presenceRepository = new InMemoryPresenceRepository();
  let failNextStateRead = false;
  let subscription;
  const documentRepository = {
    ensureDocument: (input) => baseDocuments.ensureDocument(input),
    getDocumentSnapshot: (input) => baseDocuments.getDocumentSnapshot(input),
    getDocumentState: async (input) => {
      if (failNextStateRead) {
        failNextStateRead = false;
        throw new Error("simulated transient durable-state read failure");
      }
      return baseDocuments.getDocumentState(input);
    },
    appendUpdate: (input) => baseDocuments.appendUpdate(input),
    getUpdates: (input) => baseDocuments.getUpdates(input),
    compactDocument: (input) => baseDocuments.compactDocument(input),
    storeSnapshot: (input) => baseDocuments.storeSnapshot(input)
  };
  const eventTransport = {
    async captureCursor() { return "1733500000000-5"; },
    async subscribe(input) {
      subscription = input;
      await input.onReady?.();
      return async () => {};
    },
    async close() {}
  };
  const env = await setup({ repository, documentRepository, presenceRepository, eventTransport });
  const source = createSharedDocument();
  let replica;
  try {
    const host = await createSession(env.baseUrl);
    const owner = connect(env.wsUrl, host.accessToken);
    const ownerQueue = createMessageQueue(owner);
    await once(owner, "open");
    assert.equal((await ownerQueue.next("session.snapshot")).type, "session.snapshot");
    sendEnvelope(owner, "document.open", { documentId: "fan-out-failure-document" }, host.sessionId);
    assert.equal((await ownerQueue.next("document.sync.response")).type, "document.sync.response");

    source.getText().insert(0, "durable state after failed fan-out");
    const committed = await baseDocuments.appendUpdate({
      sessionId: host.sessionId,
      documentId: "fan-out-failure-document",
      updateId: "fan-out-failure-update",
      update: source.encodeState()
    });
    assert.equal(committed.sequence, 1);

    const oldSocketClosed = once(owner, "close");
    let capturedLog = "";
    const originalWrite = process.stderr.write;
    process.stderr.write = function (chunk, ...args) {
      capturedLog += String(chunk);
      return true;
    };
    try {
      failNextStateRead = true;
      await subscription.onEvent({
        eventId: "document.updated:fan-out-failure",
        type: "document.updated",
        aggregateId: "document:fan-out-failure",
        sequence: 1,
        payload: {
          sessionId: host.sessionId,
          documentId: "fan-out-failure-document",
          sequence: committed.sequence
        }
      });
      await oldSocketClosed;
    } finally {
      process.stderr.write = originalWrite;
    }
    assert.match(capturedLog, /Realtime document fan-out failed/);
    assert.doesNotMatch(capturedLog, /simulated transient durable-state read failure/);

    const reconnected = connect(env.wsUrl, host.accessToken);
    const reconnectQueue = createMessageQueue(reconnected);
    await once(reconnected, "open");
    assert.equal((await reconnectQueue.next("session.snapshot")).type, "session.snapshot");
    sendEnvelope(reconnected, "document.open", { documentId: "fan-out-failure-document" }, host.sessionId);
    const restored = await reconnectQueue.next("document.sync.response");
    assert.equal(restored.type, "document.sync.response");
    replica = createSharedDocument();
    replica.applyUpdate(new Uint8Array(Buffer.from(restored.payload.updateBase64, "base64")));
    assert.equal(replica.getText().toString(), "durable state after failed fan-out");
    reconnected.close();
  } finally {
    source.destroy();
    replica?.destroy();
    await env.close();
  }
});

test("gateway lease cleanup completes before a reconnect can register new presence", { timeout: 20000 }, async () => {
  const repository = new InMemorySessionRepository();
  const baseDocuments = new InMemoryDocumentRepository();
  const presenceRepository = new InMemoryPresenceRepository();
  let failNextStateRead = false;
  let joinCalls = 0;
  let signalCleanupStarted;
  const cleanupStarted = new Promise((resolve) => { signalCleanupStarted = resolve; });
  let releaseCleanup;
  const cleanupGate = new Promise((resolve) => { releaseCleanup = resolve; });
  const originalJoin = presenceRepository.joinPresence.bind(presenceRepository);
  const originalRemoveGateway = presenceRepository.removeGateway.bind(presenceRepository);
  presenceRepository.joinPresence = async (input) => {
    joinCalls += 1;
    return originalJoin(input);
  };
  presenceRepository.removeGateway = async (input) => {
    signalCleanupStarted();
    await cleanupGate;
    return originalRemoveGateway(input);
  };
  const documentRepository = {
    ensureDocument: (input) => baseDocuments.ensureDocument(input),
    getDocumentSnapshot: (input) => baseDocuments.getDocumentSnapshot(input),
    getDocumentState: async (input) => {
      if (failNextStateRead) {
        failNextStateRead = false;
        throw new Error("simulated durable read failure before reconnect");
      }
      return baseDocuments.getDocumentState(input);
    },
    appendUpdate: (input) => baseDocuments.appendUpdate(input),
    getUpdates: (input) => baseDocuments.getUpdates(input),
    compactDocument: (input) => baseDocuments.compactDocument(input),
    storeSnapshot: (input) => baseDocuments.storeSnapshot(input)
  };
  let subscription;
  const eventTransport = {
    async captureCursor() { return "1733500000000-5"; },
    async subscribe(input) {
      subscription = input;
      await input.onReady?.();
      return async () => {};
    },
    async close() {}
  };
  const env = await setup({ repository, documentRepository, presenceRepository, eventTransport });
  try {
    const host = await createSession(env.baseUrl);
    const owner = connect(env.wsUrl, host.accessToken);
    const ownerQueue = createMessageQueue(owner);
    await once(owner, "open");
    await ownerQueue.next("session.snapshot");
    sendEnvelope(owner, "document.open", { documentId: "lease-cleanup-document" }, host.sessionId);
    await ownerQueue.next("document.sync.response");
    assert.equal(joinCalls, 1);

    const oldSocketClosed = once(owner, "close");
    failNextStateRead = true;
    await subscription.onEvent({
      eventId: "document.updated:lease-cleanup",
      type: "document.updated",
      aggregateId: "document:lease-cleanup",
      sequence: 1,
      payload: {
        sessionId: host.sessionId,
        documentId: "lease-cleanup-document",
        sequence: 1
      }
    });
    await oldSocketClosed;
    await cleanupStarted;

    const reconnected = connect(env.wsUrl, host.accessToken);
    const reconnectQueue = createMessageQueue(reconnected);
    await once(reconnected, "open");
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(joinCalls, 1, "new presence must wait for old gateway lease cleanup");

    releaseCleanup();
    const snapshot = await reconnectQueue.next("session.snapshot");
    assert.equal(snapshot.type, "session.snapshot");
    assert.equal(joinCalls, 2, "reconnect registers presence after cleanup completes");
    reconnected.close();
  } finally {
    releaseCleanup();
    await env.close();
  }
});

test("gateway shutdown waits for in-flight presence registration before removing leases", { timeout: 20000 }, async () => {
  const presenceRepository = new InMemoryPresenceRepository();
  let joinCalls = 0;
  let signalSecondJoin;
  const secondJoinStarted = new Promise((resolve) => { signalSecondJoin = resolve; });
  let releaseSecondJoin;
  const secondJoinGate = new Promise((resolve) => { releaseSecondJoin = resolve; });
  const originalJoin = presenceRepository.joinPresence.bind(presenceRepository);
  const order = [];
  presenceRepository.joinPresence = async (input) => {
    joinCalls += 1;
    if (joinCalls === 2) {
      signalSecondJoin();
      await secondJoinGate;
    }
    const result = await originalJoin(input);
    order.push("join-" + joinCalls + "-finished");
    return result;
  };
  const originalRemoveGateway = presenceRepository.removeGateway.bind(presenceRepository);
  presenceRepository.removeGateway = async (input) => {
    order.push("shutdown-cleanup-started");
    const result = await originalRemoveGateway(input);
    order.push("shutdown-cleanup-finished");
    return result;
  };

  const env = await setup({ presenceRepository });
  let owner;
  let joining;
  try {
    const host = await createSession(env.baseUrl);
    owner = connect(env.wsUrl, host.accessToken);
    const ownerQueue = createMessageQueue(owner);
    await once(owner, "open");
    await ownerQueue.next("session.snapshot");

    joining = connect(env.wsUrl, host.accessToken);
    await once(joining, "open");
    await secondJoinStarted;

    let shutdownSettled = false;
    const shutdown = env.realtime.close().then(() => { shutdownSettled = true; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(shutdownSettled, false,
      "shutdown must wait while a presence registration is still in flight");
    assert.equal(order.includes("shutdown-cleanup-started"), false,
      "gateway lease cleanup must not overtake an in-flight registration");

    releaseSecondJoin();
    await shutdown;
    assert.ok(order.indexOf("join-2-finished") < order.indexOf("shutdown-cleanup-started"),
      "shutdown cleanup must run after the in-flight registration settles");
    assert.ok(order.indexOf("shutdown-cleanup-started") < order.indexOf("shutdown-cleanup-finished"));
    assert.deepEqual(await presenceRepository.listActive({ sessionId: host.sessionId }), [],
      "shutdown must leave no active presence leases behind");
  } finally {
    releaseSecondJoin();
    owner?.terminate();
    joining?.terminate();
    await env.close();
  }
});

test("gateway lease cleanup waits for an in-flight presence registration", { timeout: 20000 }, async () => {
  const repository = new InMemorySessionRepository();
  const baseDocuments = new InMemoryDocumentRepository();
  const presenceRepository = new InMemoryPresenceRepository();
  let failNextStateRead = false;
  let joinCalls = 0;
  let signalSecondJoin;
  const secondJoinStarted = new Promise((resolve) => { signalSecondJoin = resolve; });
  let releaseSecondJoin;
  const secondJoinGate = new Promise((resolve) => { releaseSecondJoin = resolve; });
  let signalCleanup;
  const cleanupStarted = new Promise((resolve) => { signalCleanup = resolve; });
  const order = [];
  const originalJoin = presenceRepository.joinPresence.bind(presenceRepository);
  const originalRemoveGateway = presenceRepository.removeGateway.bind(presenceRepository);
  presenceRepository.joinPresence = async (input) => {
    joinCalls += 1;
    if (joinCalls === 2) {
      signalSecondJoin();
      await secondJoinGate;
    }
    const result = await originalJoin(input);
    order.push("join-" + joinCalls + "-finished");
    return result;
  };
  presenceRepository.removeGateway = async (input) => {
    order.push("cleanup-started");
    signalCleanup();
    const result = await originalRemoveGateway(input);
    order.push("cleanup-finished");
    return result;
  };
  const documentRepository = {
    ensureDocument: (input) => baseDocuments.ensureDocument(input),
    getDocumentSnapshot: (input) => baseDocuments.getDocumentSnapshot(input),
    getDocumentState: async (input) => {
      if (failNextStateRead) {
        failNextStateRead = false;
        throw new Error("simulated durable read failure during registration");
      }
      return baseDocuments.getDocumentState(input);
    },
    appendUpdate: (input) => baseDocuments.appendUpdate(input),
    getUpdates: (input) => baseDocuments.getUpdates(input),
    compactDocument: (input) => baseDocuments.compactDocument(input),
    storeSnapshot: (input) => baseDocuments.storeSnapshot(input)
  };
  let subscription;
  const eventTransport = {
    async captureCursor() { return "1733500000000-6"; },
    async subscribe(input) {
      subscription = input;
      await input.onReady?.();
      return async () => {};
    },
    async close() {}
  };
  const env = await setup({ repository, documentRepository, presenceRepository, eventTransport });
  let owner;
  let joining;
  try {
    const host = await createSession(env.baseUrl);
    owner = connect(env.wsUrl, host.accessToken);
    const ownerQueue = createMessageQueue(owner);
    await once(owner, "open");
    await ownerQueue.next("session.snapshot");
    sendEnvelope(owner, "document.open", { documentId: "registration-cleanup-race" }, host.sessionId);
    await ownerQueue.next("document.sync.response");

    joining = connect(env.wsUrl, host.accessToken);
    await once(joining, "open");
    await secondJoinStarted;

    const ownerClosed = once(owner, "close");
    const joiningClosed = once(joining, "close");
    failNextStateRead = true;
    await subscription.onEvent({
      eventId: "document.updated:registration-cleanup-race",
      type: "document.updated",
      aggregateId: "document:registration-cleanup-race",
      sequence: 1,
      payload: {
        sessionId: host.sessionId,
        documentId: "registration-cleanup-race",
        sequence: 1
      }
    });
    await Promise.all([ownerClosed, joiningClosed]);
    assert.equal(order.includes("cleanup-started"), false,
      "gateway cleanup must remain queued behind the in-flight registration");

    releaseSecondJoin();
    await cleanupStarted;
    assert.ok(order.indexOf("join-2-finished") < order.indexOf("cleanup-started"),
      "the in-flight lease registration must settle before gateway cleanup begins");
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(await presenceRepository.listActive({ sessionId: host.sessionId }), [],
      "cleanup must remove the just-registered lease before recovery completes");
  } finally {
    releaseSecondJoin();
    owner?.terminate();
    joining?.terminate();
    await env.close();
  }
});

test("durable transfer commit still updates the gateway and peers when the sender disconnects during persistence", { timeout: 20000 }, async () => {
  const documentRepository = new InMemoryDocumentRepository();
  const originalStoreSnapshot = documentRepository.storeSnapshot.bind(documentRepository);
  let releasePersistence;
  let persistenceStarted;
  const persistenceGate = new Promise(resolve => { releasePersistence = resolve; });
  const started = new Promise(resolve => { persistenceStarted = resolve; });
  let gateUsed = false;
  documentRepository.storeSnapshot = async (input) => {
    if (!gateUsed) {
      gateUsed = true;
      persistenceStarted();
      await persistenceGate;
    }
    return originalStoreSnapshot(input);
  };

  const env = await setup({ documentRepository });
  const source = createSharedDocument();
  let owner;
  let observer;
  try {
    const host = await createSession(env.baseUrl);
    owner = connect(env.wsUrl, host.accessToken);
    const ownerQueue = createMessageQueue(owner);
    await once(owner, "open");
    await ownerQueue.next("session.snapshot");

    observer = connect(env.wsUrl, host.accessToken);
    const observerQueue = createMessageQueue(observer);
    await once(observer, "open");
    await observerQueue.next("session.snapshot");

    for (const [socket, queue] of [[owner, ownerQueue], [observer, observerQueue]]) {
      sendEnvelope(socket, "document.open", { documentId: "disconnect-during-commit" }, host.sessionId);
      assert.equal((await queue.next("document.sync.response")).type, "document.sync.response");
    }

    source.getText().insert(0, "durable update ".repeat(9000));
    const update = Buffer.from(source.encodeState());
    assert.ok(update.byteLength > 64 * 1024);
    const transferId = randomUUID();
    const chunkSize = 48 * 1024;
    sendEnvelope(owner, "document.transfer.start", {
      documentId: "disconnect-during-commit", transferId, totalBytes: update.byteLength,
      chunkSize, sha256: createHash("sha256").update(update).digest("hex")
    }, host.sessionId);
    for (let index = 0; index < Math.ceil(update.byteLength / chunkSize); index += 1) {
      const chunk = update.subarray(index * chunkSize, (index + 1) * chunkSize);
      sendEnvelope(owner, "document.transfer.chunk", {
        documentId: "disconnect-during-commit", transferId, chunkIndex: index,
        dataBase64: chunk.toString("base64")
      }, host.sessionId);
    }
    sendEnvelope(owner, "document.transfer.complete", {
      documentId: "disconnect-during-commit", transferId
    }, host.sessionId);

    await started;
    const ownerClosed = once(owner, "close");
    owner.close();
    await ownerClosed;

    const outboundStartPromise = observerQueue.next("document.transfer.start");
    releasePersistence();
    const outboundStart = await outboundStartPromise;
    const received = Buffer.alloc(outboundStart.payload.totalBytes);
    for (let index = 0; index < Math.ceil(received.length / outboundStart.payload.chunkSize); index += 1) {
      const message = await observerQueue.next("document.transfer.chunk");
      Buffer.from(message.payload.dataBase64, "base64").copy(
        received, message.payload.chunkIndex * outboundStart.payload.chunkSize
      );
    }
    const outboundComplete = await observerQueue.next("document.transfer.complete");
    assert.equal(outboundComplete.payload.transferId, outboundStart.payload.transferId);
    assert.equal(createHash("sha256").update(received).digest("hex"), outboundStart.payload.sha256);

    const stored = await documentRepository.getDocumentSnapshot({
      sessionId: host.sessionId, documentId: "disconnect-during-commit"
    });
    assert.ok(stored.snapshot);
    const replica = createSharedDocument();
    try {
      replica.applySnapshot(stored.snapshot);
      assert.equal(replica.getText().toString(), source.getText().toString());
    } finally {
      replica.destroy();
    }
    observer.close();
  } finally {
    releasePersistence();
    source.destroy();
    await env.close();
  }
});


test("outbox operator endpoints require the shared secret and audit replay requests", async () => {
  const secret = "outbox-operator-secret-".repeat(2);
  const calls = [];
  const env = await setup({
    onOutboxDispatch: async () => ({ claimed: 0 }),
    onOutboxListDeadLetters: async ({ limit }) => {
      calls.push({ action: "list", limit });
      return [{ eventId: "event-dead", type: "document.updated", attempts: 12 }];
    },
    onOutboxReplayDeadLetter: async (input) => {
      calls.push({ action: "replay", ...input });
      return { replayed: true, eventId: input.eventId, previousAttempts: 12 };
    },
    outboxDispatchSecret: secret
  });
  try {
    const base = env.baseUrl + "/internal/outbox/dead-letters";
    const unauthorized = await fetch(base);
    assert.equal(unauthorized.status, 401);

    const listed = await fetch(base + "?limit=7", {
      headers: { authorization: "Bearer " + secret }
    });
    assert.equal(listed.status, 200);
    assert.deepEqual(calls[0], { action: "list", limit: 7 });

    const replayed = await fetch(base + "/event-dead/replay", {
      method: "POST",
      headers: {
        authorization: "Bearer " + secret,
        "content-type": "application/json"
      },
      body: JSON.stringify({
        operatorLabel: "release-operator",
        reason: "Reviewed upstream fix and approved replay."
      })
    });
    assert.equal(replayed.status, 200);
    const invalidReason = await fetch(base + "/event-dead/replay", {
      method: "POST",
      headers: { authorization: "Bearer " + secret, "content-type": "application/json" },
      body: JSON.stringify({ operatorLabel: "release-operator", reason: "bad" })
    });
    assert.equal(invalidReason.status, 400);
    assert.deepEqual(calls[1], {
      action: "replay", eventId: "event-dead",
      operatorLabel: "release-operator",
      reason: "Reviewed upstream fix and approved replay."
    });
  } finally {
    await env.close();
  }
});


test("socket close removes document awareness before releasing its presence lease", { timeout: 20000 }, async () => {
  const presenceRepository = new InMemoryPresenceRepository();
  let signalAwarenessRemoval;
  const awarenessRemovalStarted = new Promise((resolve) => { signalAwarenessRemoval = resolve; });
  let releaseAwarenessRemoval;
  const awarenessRemovalGate = new Promise((resolve) => { releaseAwarenessRemoval = resolve; });
  let signalLeaseRemoval;
  const leaseRemovalStarted = new Promise((resolve) => { signalLeaseRemoval = resolve; });
  let leaseRemovalCalls = 0;
  const originalRemoveAwareness = presenceRepository.removeAwareness.bind(presenceRepository);
  const originalLeavePresence = presenceRepository.leavePresence.bind(presenceRepository);
  presenceRepository.removeAwareness = async (input) => {
    signalAwarenessRemoval();
    await awarenessRemovalGate;
    return originalRemoveAwareness(input);
  };
  presenceRepository.leavePresence = async (input) => {
    leaseRemovalCalls += 1;
    signalLeaseRemoval();
    return originalLeavePresence(input);
  };

  const env = await setup({ presenceRepository });
  let socket;
  try {
    const host = await createSession(env.baseUrl);
    socket = connect(env.wsUrl, host.accessToken);
    const queue = createMessageQueue(socket);
    await once(socket, "open");
    await queue.next("session.snapshot");
    sendEnvelope(socket, "document.open", { documentId: "socket-close-awareness" }, host.sessionId);
    await queue.next("document.sync.response");

    const closed = once(socket, "close");
    socket.close();
    await closed;
    await awarenessRemovalStarted;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(leaseRemovalCalls, 0,
      "the presence lease must remain until document awareness cleanup settles");

    releaseAwarenessRemoval();
    await leaseRemovalStarted;
    assert.equal(leaseRemovalCalls, 1);
    assert.deepEqual(await presenceRepository.listAwareness({
      sessionId: host.sessionId, documentId: "socket-close-awareness"
    }), []);
  } finally {
    releaseAwarenessRemoval();
    socket?.terminate();
    await env.close();
  }
});


test("socket close during initial presence snapshot releases its lease", { timeout: 20000 }, async () => {
  const presenceRepository = new InMemoryPresenceRepository();
  const originalListActive = presenceRepository.listActive.bind(presenceRepository);
  const originalLeavePresence = presenceRepository.leavePresence.bind(presenceRepository);
  let blockNextRead = true;
  let signalReadStarted;
  const readStarted = new Promise((resolve) => { signalReadStarted = resolve; });
  let releaseRead;
  const readGate = new Promise((resolve) => { releaseRead = resolve; });
  let signalLeaseReleased;
  const leaseReleased = new Promise((resolve) => { signalLeaseReleased = resolve; });
  presenceRepository.listActive = async (input) => {
    const participants = await originalListActive(input);
    if (blockNextRead) {
      blockNextRead = false;
      signalReadStarted();
      await readGate;
    }
    return participants;
  };
  presenceRepository.leavePresence = async (input) => {
    const result = await originalLeavePresence(input);
    signalLeaseReleased();
    return result;
  };

  const env = await setup({ presenceRepository });
  let socket;
  try {
    const host = await createSession(env.baseUrl);
    socket = connect(env.wsUrl, host.accessToken);
    await once(socket, "open");
    await readStarted;

    const closed = once(socket, "close");
    socket.close();
    await closed;
    releaseRead();
    await leaseReleased;
    assert.deepEqual(await originalListActive({ sessionId: host.sessionId }), [],
      "a socket closed before initialization completes must not retain a presence lease");
  } finally {
    releaseRead();
    socket?.terminate();
    await env.close();
  }
});

test("realtime shutdown reports transport close failure after completing WebSocket cleanup", async () => {
  const transportFailure = new Error("Redis transport failed to close");
  const eventTransport = {
    async captureCursor() { return "0-0"; },
    async subscribe() { return async () => {}; },
    async close() { throw transportFailure; }
  };
  const env = await setup({ eventTransport });
  try {
    await assert.rejects(env.realtime.close(), (error) => {
      assert.match(error.message, /Failed to close realtime event transport/);
      assert.equal(error.cause, transportFailure);
      return true;
    });
    // The rejected close promise is shared: callers cannot accidentally start
    // a second teardown while the first one has already completed its cleanup.
    await assert.rejects(env.realtime.close(), /Failed to close realtime event transport/);
  } finally {
    for (const client of realtimeClients) client.terminate();
    await new Promise((resolve) => {
      env.server.close(resolve);
      env.server.closeAllConnections();
    });
  }
});



test("committed document events ignore duplicate and out-of-order sequences after reconciliation", { timeout: 20000 }, async () => {
  const repository = new InMemorySessionRepository();
  const documentRepository = new InMemoryDocumentRepository();
  let stateReads = 0;
  const readDocumentState = documentRepository.getDocumentState.bind(documentRepository);
  documentRepository.getDocumentState = async (input) => {
    stateReads += 1;
    return readDocumentState(input);
  };
  const presenceRepository = new InMemoryPresenceRepository();
  let subscription;
  const eventTransport = {
    async captureCursor() { return "1733500000000-5"; },
    async subscribe(input) {
      subscription = input;
      await input.onReady?.();
      return async () => {};
    },
    async close() {}
  };
  const env = await setup({ repository, documentRepository, presenceRepository, eventTransport });
  const source = createSharedDocument();
  try {
    const host = await createSession(env.baseUrl);
    const owner = connect(env.wsUrl, host.accessToken);
    const queue = createMessageQueue(owner);
    await once(owner, "open");
    assert.equal((await queue.next("session.snapshot")).type, "session.snapshot");
    sendEnvelope(owner, "document.open", { documentId: "ordered-event-document" }, host.sessionId);
    assert.equal((await queue.next("document.sync.response")).type, "document.sync.response");
    stateReads = 0;

    source.getText().insert(0, "first");
    const first = await documentRepository.appendUpdate({
      sessionId: host.sessionId, documentId: "ordered-event-document",
      updateId: "ordered-event-first", update: source.encodeState()
    });
    source.getText().insert(source.getText().length, " second");
    const second = await documentRepository.appendUpdate({
      sessionId: host.sessionId, documentId: "ordered-event-document",
      updateId: "ordered-event-second", update: source.encodeState()
    });
    assert.equal(first.sequence, 1);
    assert.equal(second.sequence, 2);

    let documentUpdates = 0;
    owner.on("message", (data) => {
      if (JSON.parse(data.toString()).type === "document.update") documentUpdates += 1;
    });
    const event = (sequence) => ({
      eventId: `document.updated:ordered-${sequence}`,
      type: "document.updated",
      aggregateId: "document:ordered-events",
      sequence,
      payload: {
        sessionId: host.sessionId,
        documentId: "ordered-event-document",
        sequence
      }
    });

    await subscription.onEvent(event(second.sequence));
    const delivered = await queue.next("document.update");
    assert.equal(stateReads, 1, "the first unseen sequence must reconcile from durable state");
    assert.equal(delivered.payload.serverSequence, second.sequence);
    await subscription.onEvent(event(first.sequence));
    await subscription.onEvent(event(second.sequence));
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(documentUpdates, 1);
    assert.equal(stateReads, 1, "duplicate and stale events must not trigger redundant durable reads");

    owner.close();
  } finally {
    source.destroy();
    await env.close();
  }
});


test("concurrent durable update prevents a large snapshot transfer from overwriting newer state", { timeout: 20000 }, async () => {
  const baseDocuments = new InMemoryDocumentRepository();
  const concurrentState = createSharedDocument();
  let subscription;
  let injected = false;
  const documentRepository = {
    ensureDocument: (input) => baseDocuments.ensureDocument(input),
    getDocumentSnapshot: (input) => baseDocuments.getDocumentSnapshot(input),
    getDocumentState: (input) => baseDocuments.getDocumentState(input),
    appendUpdate: (input) => baseDocuments.appendUpdate(input),
    getUpdates: (input) => baseDocuments.getUpdates(input),
    compactDocument: (input) => baseDocuments.compactDocument(input),
    storeSnapshot: async (input) => {
      if (!injected) {
        injected = true;
        concurrentState.getText().insert(0, "committed by another gateway");
        await baseDocuments.appendUpdate({
          sessionId: input.sessionId,
          documentId: input.documentId,
          updateId: "concurrent-gateway-update",
          update: concurrentState.encodeState()
        });
      }
      return baseDocuments.storeSnapshot(input);
    }
  };
  const eventTransport = {
    async captureCursor() { return "1733500000000-5"; },
    async subscribe(input) {
      subscription = input;
      await input.onReady?.();
      return async () => {};
    },
    async close() {}
  };
  const env = await setup({ documentRepository, eventTransport });
  const staleTransfer = createSharedDocument();
  let observerReplica;
  try {
    const host = await createSession(env.baseUrl);
    const owner = connect(env.wsUrl, host.accessToken);
    const ownerQueue = createMessageQueue(owner);
    await once(owner, "open");
    assert.equal((await ownerQueue.next("session.snapshot")).type, "session.snapshot");
    const observer = connect(env.wsUrl, host.accessToken);
    const observerQueue = createMessageQueue(observer);
    await once(observer, "open");
    assert.equal((await observerQueue.next("session.snapshot")).type, "session.snapshot");

    for (const socket of [owner, observer]) {
      sendEnvelope(socket, "document.open", { documentId: "concurrent-transfer-doc" }, host.sessionId);
      assert.equal((await (socket === owner ? ownerQueue : observerQueue).next("document.sync.response")).type, "document.sync.response");
    }

    staleTransfer.getText().insert(0, "stale full snapshot");
    const bytes = Buffer.from(staleTransfer.encodeState());
    const transferId = randomUUID();
    sendEnvelope(owner, "document.transfer.start", {
      documentId: "concurrent-transfer-doc", transferId,
      totalBytes: bytes.byteLength, chunkSize: 48 * 1024,
      sha256: createHash("sha256").update(bytes).digest("hex")
    }, host.sessionId);
    sendEnvelope(owner, "document.transfer.chunk", {
      documentId: "concurrent-transfer-doc", transferId,
      chunkIndex: 0, dataBase64: bytes.toString("base64")
    }, host.sessionId);
    const staleErrorPromise = ownerQueue.next("protocol.error");
    sendEnvelope(owner, "document.transfer.complete", {
      documentId: "concurrent-transfer-doc", transferId
    }, host.sessionId);
    const staleError = await staleErrorPromise;
    assert.equal(staleError.payload.code, "DOCUMENT_STALE");
    assert.equal(injected, true);

    const durableBeforeRecovery = await baseDocuments.getDocumentState({
      sessionId: host.sessionId, documentId: "concurrent-transfer-doc"
    });
    assert.equal(durableBeforeRecovery.snapshot, null);
    assert.deepEqual(durableBeforeRecovery.updates.map((item) => item.sequence), [1]);

    const updatePromise = observerQueue.next("document.update");
    await subscription.onEvent({
      eventId: "document.updated:concurrent-transfer",
      type: "document.updated",
      aggregateId: "document:concurrent-transfer",
      sequence: 1,
      payload: {
        sessionId: host.sessionId,
        documentId: "concurrent-transfer-doc",
        sequence: 1
      }
    });
    const delivered = await updatePromise;
    observerReplica = createSharedDocument();
    observerReplica.applyUpdate(new Uint8Array(Buffer.from(delivered.payload.updateBase64, "base64")));
    assert.equal(observerReplica.getText().toString(), "committed by another gateway");

    const durableAfterRecovery = await baseDocuments.getDocumentState({
      sessionId: host.sessionId, documentId: "concurrent-transfer-doc"
    });
    assert.equal(durableAfterRecovery.snapshot, null);
    assert.equal(durableAfterRecovery.updates.length, 1);
    owner.close();
    observer.close();
  } finally {
    concurrentState.destroy();
    staleTransfer.destroy();
    observerReplica?.destroy();
    await env.close();
  }
});

test("HTTP API hides unexpected repository exception details", async () => {
  const env = await setup();
  try {
    const host = await createSession(env.baseUrl);
    const internalDetail = "postgres://private-host.internal:5432/production";
    env.repository.changeParticipantRole = async () => {
      throw new Error(internalDetail);
    };

    const response = await fetch(
      `${env.baseUrl}/v1/sessions/${host.sessionId}/participants/${randomUUID()}`,
      {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${host.accessToken}`,
          "content-type": "application/json"
        },
        body: JSON.stringify({ role: "editor" })
      }
    );

    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { error: "Internal server error." });
  } finally {
    await env.close();
  }
});



test("gateway shutdown drains an in-flight presence heartbeat before removing leases", { timeout: 15000 }, async () => {
  const presenceRepository = new InMemoryPresenceRepository();
  let signalHeartbeat;
  const heartbeatStarted = new Promise((resolve) => { signalHeartbeat = resolve; });
  let releaseHeartbeat;
  const heartbeatGate = new Promise((resolve) => { releaseHeartbeat = resolve; });
  let heartbeatFinished = false;
  const originalHeartbeat = presenceRepository.heartbeat.bind(presenceRepository);
  presenceRepository.heartbeat = async (input) => {
    signalHeartbeat();
    await heartbeatGate;
    const result = await originalHeartbeat(input);
    heartbeatFinished = true;
    return result;
  };

  const env = await setup({ presenceRepository, presenceLeaseMs: 10_000 });
  try {
    await heartbeatStarted;
    let shutdownSettled = false;
    const shutdown = env.realtime.close().then(() => { shutdownSettled = true; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(shutdownSettled, false,
      "shutdown must wait for a heartbeat that already entered the repository");
    assert.equal(heartbeatFinished, false);

    releaseHeartbeat();
    await shutdown;
    assert.equal(heartbeatFinished, true,
      "the in-flight heartbeat must finish before gateway lease cleanup and transport teardown");
  } finally {
    releaseHeartbeat();
    await env.close();
  }
});


test("realtime shutdown drains in-flight websocket messages and async socket cleanup", { timeout: 10000 }, async () => {
  const presenceRepository = new InMemoryPresenceRepository();
  const env = await setup({ presenceRepository });
  let releaseActivity;
  let activityStarted;
  let shutdownFinished = false;
  try {
    const host = await createSession(env.baseUrl);
    const socket = connect(env.wsUrl, host.accessToken);
    const messages = createMessageQueue(socket);
    await once(socket, "open");
    assert.equal((await messages.next("session.snapshot")).type, "session.snapshot");

    const originalSetActivity = presenceRepository.setActivity.bind(presenceRepository);
    const activityGate = new Promise((resolve) => { releaseActivity = resolve; });
    const activityEntered = new Promise((resolve) => { activityStarted = resolve; });
    presenceRepository.setActivity = async (...args) => {
      activityStarted();
      await activityGate;
      return originalSetActivity(...args);
    };

    sendEnvelope(socket, "presence.update", { state: "active" }, host.sessionId);
    await activityEntered;

    const socketClosed = once(socket, "close");
    const shutdown = env.realtime.close().then(() => { shutdownFinished = true; });
    await socketClosed;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(shutdownFinished, false,
      "shutdown must wait for the admitted message and its database-backed socket cleanup");

    releaseActivity();
    await shutdown;
    assert.equal(shutdownFinished, true);
  } finally {
    releaseActivity?.();
    await env.close();
  }
});


test("realtime shutdown drains outbox work enqueued by subscription cleanup callbacks", { timeout: 10000 }, async () => {
  let dispatchCount = 0;
  let signalThirdDispatch;
  let releaseThirdDispatch;
  const thirdDispatchStarted = new Promise((resolve) => { signalThirdDispatch = resolve; });
  const thirdDispatchGate = new Promise((resolve) => { releaseThirdDispatch = resolve; });
  const documentRepository = {
    async subscribe(_listener, lifecycle) {
      return async () => {
        await lifecycle.onDisconnect();
      };
    }
  };
  const env = await setup({
    documentRepository,
    dispatchOutbox: async () => {
      dispatchCount += 1;
      if (dispatchCount === 3) {
        signalThirdDispatch();
        await thirdDispatchGate;
      }
      return { dispatched: 0 };
    }
  });
  let shutdownFinished = false;
  try {
    const shutdown = env.realtime.close().then(() => { shutdownFinished = true; });
    await thirdDispatchStarted;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(shutdownFinished, false,
      "shutdown must drain dispatch work enqueued by a subscription callback after the first queue drain");

    releaseThirdDispatch();
    await shutdown;
    assert.equal(dispatchCount, 3);
    assert.equal(shutdownFinished, true);
  } finally {
    releaseThirdDispatch();
    await env.close();
  }
});


test("realtime shutdown drains durable document fan-out callbacks from non-draining transports", { timeout: 10000 }, async () => {
  const baseDocuments = new InMemoryDocumentRepository();
  let subscription;
  let stateReads = 0;
  let signalRead;
  let releaseRead;
  const blockedReadStarted = new Promise((resolve) => { signalRead = resolve; });
  const blockedReadGate = new Promise((resolve) => { releaseRead = resolve; });
  const documentRepository = {
    ensureDocument: (input) => baseDocuments.ensureDocument(input),
    async getDocumentState(input) {
      stateReads += 1;
      if (stateReads === 3) {
        signalRead();
        await blockedReadGate;
        return { snapshot: null, updates: [], sequence: 1 };
      }
      return baseDocuments.getDocumentState(input);
    },
    getDocumentSnapshot: (input) => baseDocuments.getDocumentSnapshot(input),
    getUpdates: (input) => baseDocuments.getUpdates(input),
    appendUpdate: (input) => baseDocuments.appendUpdate(input),
    compactDocument: (input) => baseDocuments.compactDocument(input),
    storeSnapshot: (input) => baseDocuments.storeSnapshot(input),
    async subscribe() { return async () => {}; }
  };
  const eventTransport = {
    async captureCursor() { return "1733500000000-5"; },
    async subscribe(input) {
      subscription = input;
      await input.onReady?.();
      // Deliberately model a transport whose unsubscribe only detaches future
      // callbacks and does not wait for callbacks already in progress.
      return async () => {};
    },
    async close() {}
  };
  const env = await setup({ documentRepository, eventTransport });
  let socket;
  try {
    const host = await createSession(env.baseUrl);
    socket = connect(env.wsUrl, host.accessToken);
    const queue = createMessageQueue(socket);
    await once(socket, "open");
    await queue.next("session.snapshot");
    sendEnvelope(socket, "document.open", { documentId: "shutdown-document-fanout" }, host.sessionId);
    assert.equal((await queue.next("document.sync.response")).type, "document.sync.response");

    const event = subscription.onEvent({
      eventId: "document.updated:shutdown-drain",
      type: "document.updated",
      aggregateId: "document:shutdown-drain",
      sequence: 1,
      payload: {
        sessionId: host.sessionId,
        documentId: "shutdown-document-fanout",
        sequence: 1
      }
    });
    await blockedReadStarted;

    let shutdownFinished = false;
    const shutdown = env.realtime.close().then(() => { shutdownFinished = true; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(shutdownFinished, false,
      "gateway shutdown must wait for a document fan-out callback even when transport unsubscribe does not drain it");

    releaseRead();
    await Promise.all([event, shutdown]);
    assert.equal(shutdownFinished, true);
  } finally {
    releaseRead();
    socket?.terminate();
    await env.close();
  }
});


test("realtime shutdown drains late transport callbacks before closing the event transport", { timeout: 10000 }, async () => {
  let callbacks;
  let transportClosed = false;
  let shutdownStarted = false;
  let shutdownDispatchCount = 0;
  const eventTransport = {
    async captureCursor() { return "1733500000000-7"; },
    async subscribe(input) {
      callbacks = input;
      await input.onReady?.();
      // This transport detaches without joining a callback already admitted.
      return async () => { void callbacks.onError?.(); };
    },
    async close() { transportClosed = true; }
  };
  const dispatchOutbox = async () => {
    if (shutdownStarted) shutdownDispatchCount += 1;
    assert.equal(transportClosed, false,
      "the final callback-triggered outbox dispatch must run before transport close");
    return { claimed: 0, published: 0, retried: 0, deadLettered: 0, leaseLost: 0 };
  };
  const env = await setup({ eventTransport, dispatchOutbox });
  try {
    shutdownStarted = true;
    await env.realtime.close();
    assert.equal(shutdownDispatchCount, 1,
      "the late event-loss callback must enqueue and complete its final outbox dispatch");
    assert.equal(transportClosed, true);
  } finally {
    await env.close();
  }
});

test("gateway shutdown waits for an in-flight presence registration before removing gateway leases", { timeout: 15000 }, async () => {
  const presenceRepository = new InMemoryPresenceRepository();
  let signalJoin;
  let releaseJoin;
  const joinStarted = new Promise((resolve) => { signalJoin = resolve; });
  const joinGate = new Promise((resolve) => { releaseJoin = resolve; });
  const originalJoinPresence = presenceRepository.joinPresence.bind(presenceRepository);
  presenceRepository.joinPresence = async (input) => {
    signalJoin();
    await joinGate;
    return originalJoinPresence(input);
  };

  const env = await setup({ presenceRepository, presenceLeaseMs: 10_000 });
  let socket;
  try {
    const host = await createSession(env.baseUrl);
    socket = connect(env.wsUrl, host.accessToken);
    await once(socket, "open");
    await joinStarted;

    let shutdownFinished = false;
    const shutdown = env.realtime.close().then(() => { shutdownFinished = true; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(shutdownFinished, false,
      "shutdown must wait for a registration already admitted to the gateway lifecycle queue");

    releaseJoin();
    await shutdown;
    assert.equal(shutdownFinished, true);
    assert.deepEqual(await presenceRepository.listActive({ sessionId: host.sessionId }), [],
      "a registration completing during shutdown must not leave an active presence lease");
  } finally {
    releaseJoin();
    socket?.terminate();
    await env.close();
  }
});


test("event-loss and stream-gap recovery serialize gateway lease cleanup", { timeout: 10000 }, async () => {
  const presenceRepository = new InMemoryPresenceRepository();
  let callbacks;
  let signalFirst;
  const firstStarted = new Promise((resolve) => { signalFirst = resolve; });
  let releaseFirst;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  const originalRemove = presenceRepository.removeGateway.bind(presenceRepository);
  let active = 0;
  let maximumActive = 0;
  let calls = 0;
  presenceRepository.removeGateway = async (input) => {
    calls += 1;
    active += 1;
    maximumActive = Math.max(maximumActive, active);
    if (calls === 1) {
      signalFirst();
      await firstGate;
    }
    try { return await originalRemove(input); }
    finally { active -= 1; }
  };
  const eventTransport = {
    async captureCursor() { return "1733500000000-8"; },
    async subscribe(input) {
      callbacks = input;
      await input.onReady?.();
      return async () => {};
    },
    async close() {}
  };
  const env = await setup({ presenceRepository, eventTransport });
  try {
    const eventLoss = callbacks.onError();
    await firstStarted;
    const streamGap = callbacks.onGap({ captureCursor: async () => "1733500000000-9" });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls, 1, "stream-gap cleanup must queue behind event-loss cleanup");
    assert.equal(maximumActive, 1);
    releaseFirst();
    await Promise.all([eventLoss, streamGap]);
    assert.equal(calls, 2);
    assert.equal(maximumActive, 1, "gateway lease removals must not overlap");
  } finally {
    releaseFirst();
    await env.close();
  }
});



test("stale transport readiness waits for every queued recovery cleanup", { timeout: 10000 }, async () => {
  let callbacks;
  let signalFirst;
  const firstStarted = new Promise((resolve) => { signalFirst = resolve; });
  let releaseFirst;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  let signalSecond;
  const secondStarted = new Promise((resolve) => { signalSecond = resolve; });
  let releaseSecond;
  const secondGate = new Promise((resolve) => { releaseSecond = resolve; });
  const presenceRepository = new InMemoryPresenceRepository();
  const originalRemove = presenceRepository.removeGateway.bind(presenceRepository);
  let removals = 0;
  presenceRepository.removeGateway = async (input) => {
    removals += 1;
    if (removals === 1) {
      signalFirst();
      await firstGate;
    } else if (removals === 2) {
      signalSecond();
      await secondGate;
    }
    return originalRemove(input);
  };
  const eventTransport = {
    async captureCursor() { return "1733500000000-11"; },
    async subscribe(input) {
      callbacks = input;
      await input.onReady?.();
      return async () => {};
    },
    async close() {}
  };
  const env = await setup({ presenceRepository, eventTransport });
  let socket;
  try {
    const host = await createSession(env.baseUrl);
    const firstRecovery = callbacks.onError();
    await firstStarted;

    // This readiness callback observes the first cleanup and then becomes
    // stale when a second recovery queues another gateway lease removal.
    const staleReadiness = callbacks.onReady();
    const secondRecovery = callbacks.onGap({
      captureCursor: async () => "1733500000000-12"
    });
    releaseFirst();
    await secondStarted;

    let readinessSettled = false;
    void staleReadiness.finally(() => { readinessSettled = true; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(readinessSettled, false,
      "an older onReady callback must remain blocked by the newer recovery cleanup");

    socket = connect(env.wsUrl, host.accessToken);
    const status = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("WebSocket upgrade did not respond")), 2000);
      socket.once("unexpected-response", (_request, response) => {
        clearTimeout(timeout);
        resolve(response.statusCode);
      });
      socket.once("open", () => {
        clearTimeout(timeout);
        resolve(101);
      });
      socket.once("error", (error) => {
        if (!socket.destroyed) reject(error);
      });
    });
    assert.equal(status, 503,
      "new connections must remain unavailable until the latest recovery cleanup settles");

    releaseSecond();
    await Promise.all([firstRecovery, secondRecovery, staleReadiness]);
    assert.equal(removals, 2);
  } finally {
    releaseFirst();
    releaseSecond();
    socket?.terminate();
    await env.close();
  }
});


test("stale document loads cannot publish or evict a newer recovery-generation load", { timeout: 10000 }, async () => {
  const baseDocuments = new InMemoryDocumentRepository();
  let callbacks;
  let stateReads = 0;
  let signalFirst;
  const firstStarted = new Promise((resolve) => { signalFirst = resolve; });
  let releaseFirst;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  let signalSecond;
  const secondStarted = new Promise((resolve) => { signalSecond = resolve; });
  let releaseSecond;
  const secondGate = new Promise((resolve) => { releaseSecond = resolve; });
  const documentRepository = {
    ensureDocument: (input) => baseDocuments.ensureDocument(input),
    async getDocumentState(input) {
      stateReads += 1;
      if (stateReads === 1) {
        signalFirst();
        await firstGate;
      } else if (stateReads === 2) {
        signalSecond();
        await secondGate;
      }
      return baseDocuments.getDocumentState(input);
    },
    getDocumentSnapshot: (input) => baseDocuments.getDocumentSnapshot(input),
    getUpdates: (input) => baseDocuments.getUpdates(input),
    appendUpdate: (input) => baseDocuments.appendUpdate(input),
    compactDocument: (input) => baseDocuments.compactDocument(input),
    storeSnapshot: (input) => baseDocuments.storeSnapshot(input),
    async subscribe() { return async () => {}; }
  };
  const eventTransport = {
    async captureCursor() { return "1733500000000-13"; },
    async subscribe(input) {
      callbacks = input;
      await input.onReady?.();
      return async () => {};
    },
    async close() {}
  };
  const env = await setup({ documentRepository, eventTransport });
  let firstSocket;
  let secondSocket;
  let thirdSocket;
  try {
    const host = await createSession(env.baseUrl);
    firstSocket = connect(env.wsUrl, host.accessToken);
    const firstQueue = createMessageQueue(firstSocket);
    await once(firstSocket, "open");
    await firstQueue.next("session.snapshot");
    sendEnvelope(firstSocket, "document.open", { documentId: "recovery-generation-load" }, host.sessionId);
    await firstStarted;

    await callbacks.onError();
    await callbacks.onReady();

    secondSocket = connect(env.wsUrl, host.accessToken);
    const secondQueue = createMessageQueue(secondSocket);
    await once(secondSocket, "open");
    await secondQueue.next("session.snapshot");
    sendEnvelope(secondSocket, "document.open", { documentId: "recovery-generation-load" }, host.sessionId);
    await secondStarted;
    assert.equal(stateReads, 2, "the new recovery generation must start a fresh document load");

    // The old load now observes a changed generation and rejects. Its finally
    // must not delete the newer load currently stored under the same key.
    releaseFirst();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(stateReads, 2);

    thirdSocket = connect(env.wsUrl, host.accessToken);
    const thirdQueue = createMessageQueue(thirdSocket);
    await once(thirdSocket, "open");
    await thirdQueue.next("session.snapshot");
    sendEnvelope(thirdSocket, "document.open", { documentId: "recovery-generation-load" }, host.sessionId);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(stateReads, 2,
      "a third client must join the current load instead of starting a duplicate after the old load settles");

    releaseSecond();
    await secondQueue.next("document.sync.response");
    await thirdQueue.next("document.sync.response");
    assert.equal(stateReads, 3,
      "only the new load and its authoritative reconciliation read should reach the repository");
  } finally {
    releaseFirst();
    releaseSecond();
    firstSocket?.terminate();
    secondSocket?.terminate();
    thirdSocket?.terminate();
    await env.close();
  }
});

test("event-loss recovery defers document replica destruction until admitted fan-out settles", { timeout: 10000 }, async () => {
  const baseDocuments = new InMemoryDocumentRepository();
  let subscription;
  let stateReads = 0;
  let signalRead;
  const blockedReadStarted = new Promise((resolve) => { signalRead = resolve; });
  let releaseRead;
  const blockedReadGate = new Promise((resolve) => { releaseRead = resolve; });
  const documentRepository = {
    ensureDocument: (input) => baseDocuments.ensureDocument(input),
    async getDocumentState(input) {
      stateReads += 1;
      if (stateReads === 3) {
        signalRead();
        await blockedReadGate;
      }
      return baseDocuments.getDocumentState(input);
    },
    getDocumentSnapshot: (input) => baseDocuments.getDocumentSnapshot(input),
    getUpdates: (input) => baseDocuments.getUpdates(input),
    appendUpdate: (input) => baseDocuments.appendUpdate(input),
    compactDocument: (input) => baseDocuments.compactDocument(input),
    storeSnapshot: (input) => baseDocuments.storeSnapshot(input),
    async subscribe() { return async () => {}; }
  };
  const eventTransport = {
    async captureCursor() { return "1733500000000-10"; },
    async subscribe(input) {
      subscription = input;
      await input.onReady?.();
      return async () => {};
    },
    async close() {}
  };
  const env = await setup({ documentRepository, eventTransport });
  const committed = createSharedDocument();
  const originalStderrWrite = process.stderr.write;
  let fanoutFailureLogged = false;
  process.stderr.write = function (chunk, ...args) {
    if (String(chunk).includes("Realtime document fan-out failed")) fanoutFailureLogged = true;
    return originalStderrWrite.call(this, chunk, ...args);
  };
  let socket;
  try {
    const host = await createSession(env.baseUrl);
    socket = connect(env.wsUrl, host.accessToken);
    const queue = createMessageQueue(socket);
    await once(socket, "open");
    await queue.next("session.snapshot");
    sendEnvelope(socket, "document.open", { documentId: "recovery-retirement" }, host.sessionId);
    await queue.next("document.sync.response");

    committed.getText().insert(0, "durable update during recovery");
    await baseDocuments.appendUpdate({
      sessionId: host.sessionId,
      documentId: "recovery-retirement",
      updateId: "recovery-retirement-update",
      update: committed.encodeState(),
      expectedSequence: 0
    });

    const fanout = subscription.onEvent({
      eventId: "document.updated:recovery-retirement",
      type: "document.updated",
      aggregateId: "document:recovery-retirement",
      sequence: 1,
      payload: {
        sessionId: host.sessionId,
        documentId: "recovery-retirement",
        sequence: 1
      }
    });
    await blockedReadStarted;

    const recovery = subscription.onError();
    await new Promise((resolve) => setImmediate(resolve));
    releaseRead();
    await Promise.all([fanout, recovery]);
    assert.equal(fanoutFailureLogged, false,
      "the in-flight fan-out must finish against its replica before recovery destroys it");
    assert.equal((await baseDocuments.getDocumentState({
      sessionId: host.sessionId, documentId: "recovery-retirement"
    })).updates.length, 1);
  } finally {
    releaseRead();
    process.stderr.write = originalStderrWrite;
    committed.destroy();
    socket?.terminate();
    await env.close();
  }
});
