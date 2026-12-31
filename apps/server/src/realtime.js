import { createHash, randomUUID } from "node:crypto";
import { WebSocketServer, WebSocket } from "ws";
import { createEnvelope, validateEnvelope } from "../../../packages/protocol/src/index.js";
import { DocumentTransferAssembler } from "../../../packages/protocol/src/document-transfer.js";
import { createSharedDocument } from "../../../packages/documents/src/index.js";
import { InMemoryDocumentRepository, InMemoryPresenceRepository } from "../../../packages/persistence/src/index.js";

const MAX_MESSAGE_BYTES = 96 * 1024;
const MAX_DOCUMENTS_PER_SESSION = 64;
const SNAPSHOT_COMPACT_UPDATE_THRESHOLD = 500;
const SNAPSHOT_COMPACT_BYTES_THRESHOLD = 1024 * 1024;
const HEARTBEAT_INTERVAL_MS = 30_000;
const MAX_OUTBOUND_BUFFER_BYTES = 2 * 1024 * 1024;
const TRANSFER_CHUNK_BYTES = 48 * 1024;
const MAX_PENDING_MESSAGES_PER_SOCKET = 416;
const DEFAULT_MAX_PENDING_MESSAGES_PER_GATEWAY = 1024;
const DEFAULT_EVENT_RATE_LIMITS = Object.freeze({
  "presence.update": 120,
  "document.open": 60,
  "document.sync.request": 120,
  "document.update": 240,
  "document.awareness": 240,
  "document.close": 60,
  "document.transfer.start": 8,
  "document.transfer.chunk": 400,
  "document.transfer.control": 32,
  "terminal.request": 6,
  "terminal.grant": 12,
  "terminal.deny": 12,
  "terminal.input": 300,
  "terminal.output": 1200,
  "terminal.resize": 30,
  "terminal.close": 12,
  "terminal.exit": 12
});
const hashToken = (token) => createHash("sha256").update(token).digest("hex");

const readBearer = (request) => {
  const match = /^Bearer ([A-Za-z0-9_-]{40,100})$/.exec(request.headers.authorization ?? "");
  return match?.[1] ?? null;
};

function safeSend(socket, value) {
  if (socket.readyState !== WebSocket.OPEN) return false;
  if (socket.bufferedAmount > MAX_OUTBOUND_BUFFER_BYTES) {
    socket.close(1013, "Realtime client is too slow.");
    return false;
  }
  socket.send(JSON.stringify(value));
  return true;
}

function safeSendAsync(socket, value) {
  if (socket.readyState !== WebSocket.OPEN) return Promise.resolve(false);
  if (socket.bufferedAmount > MAX_OUTBOUND_BUFFER_BYTES) {
    socket.close(1013, "Realtime client is too slow.");
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      socket.close(1013, "Realtime client did not accept document data in time.");
      resolve(false);
    }, 5000);
    socket.send(JSON.stringify(value), (error) => {
      clearTimeout(timer);
      resolve(!error && socket.readyState === WebSocket.OPEN);
    });
  });
}

async function sendChunkedTransfer(socket, {
  sessionId, senderId, documentId, bytes, syncStateVectorBase64
}) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 1 || bytes.byteLength > 16 * 1024 * 1024) {
    throw new RangeError("Chunked transfer payload must contain between 1 byte and 16 MiB.");
  }
  const transferId = randomUUID();
  const digest = createHash("sha256").update(bytes).digest("hex");
  const chunkCount = Math.ceil(bytes.byteLength / TRANSFER_CHUNK_BYTES);
  const startPayload = {
    documentId,
    transferId,
    totalBytes: bytes.byteLength,
    chunkSize: TRANSFER_CHUNK_BYTES,
    sha256: digest,
    ...(syncStateVectorBase64 ? { syncStateVectorBase64 } : {})
  };
  let sent = await safeSendAsync(socket, createEnvelope({
    type: "document.transfer.start", sessionId, senderId, payload: startPayload
  }));
  for (let index = 0; sent && index < chunkCount && socket.readyState === WebSocket.OPEN; index += 1) {
    const chunk = bytes.subarray(index * TRANSFER_CHUNK_BYTES, (index + 1) * TRANSFER_CHUNK_BYTES);
    sent = await safeSendAsync(socket, createEnvelope({
      type: "document.transfer.chunk", sessionId, senderId,
      payload: { documentId, transferId, chunkIndex: index, dataBase64: encode(chunk) }
    }));
  }
  if (sent && socket.readyState === WebSocket.OPEN) {
    sent = await safeSendAsync(socket, createEnvelope({
      type: "document.transfer.complete", sessionId, senderId,
      payload: { documentId, transferId }
    }));
  }
  return sent;
}

function encode(bytes) {
  return Buffer.from(bytes).toString("base64");
}

function decode(value) {
  return new Uint8Array(Buffer.from(value, "base64"));
}

export function attachRealtime(server, {
  repository,
  documentRepository = new InMemoryDocumentRepository(),
  presenceRepository = new InMemoryPresenceRepository(),
  gatewayId = randomUUID(),
  presenceLeaseMs = 90_000,
  eventRateLimits = {},
  maxConnectionsPerSession = 32,
  maxTotalConnections = 500,
  maxPendingMessagesPerGateway = DEFAULT_MAX_PENDING_MESSAGES_PER_GATEWAY,
  authorizationHeartbeatIntervalMs = HEARTBEAT_INTERVAL_MS,
  allowedOrigins = [],
  maxPendingUpgrades = 64,
  terminalEnabled = false,
  eventTransport,
  dispatchOutbox
}) {
  if (!Number.isSafeInteger(maxConnectionsPerSession) || maxConnectionsPerSession < 1 || maxConnectionsPerSession > 1000) {
    throw new RangeError('maxConnectionsPerSession must be an integer between 1 and 1000.');
  }
  if (!Number.isSafeInteger(maxTotalConnections) || maxTotalConnections < 1 || maxTotalConnections > 5000) {
    throw new RangeError('maxTotalConnections must be an integer between 1 and 5000.');
  }
  if (!Number.isSafeInteger(maxPendingMessagesPerGateway) ||
      maxPendingMessagesPerGateway < 1 || maxPendingMessagesPerGateway > 100_000) {
    throw new RangeError('maxPendingMessagesPerGateway must be an integer between 1 and 100000.');
  }
  if (!Number.isSafeInteger(authorizationHeartbeatIntervalMs) ||
      authorizationHeartbeatIntervalMs < 100 || authorizationHeartbeatIntervalMs > 120_000) {
    throw new RangeError('authorizationHeartbeatIntervalMs must be an integer between 100 and 120000.');
  }
  if (!Array.isArray(allowedOrigins) || allowedOrigins.some((origin) => {
    if (typeof origin !== "string" || origin.length === 0) return true;
    try {
      const parsed = new URL(origin);
      return parsed.origin !== origin || !["http:", "https:"].includes(parsed.protocol);
    } catch {
      return true;
    }
  })) {
    throw new TypeError("allowedOrigins must contain exact HTTP(S) origins.");
  }
  const allowedOriginSet = new Set(allowedOrigins);
  if (!Number.isSafeInteger(maxPendingUpgrades) || maxPendingUpgrades < 1 || maxPendingUpgrades > 1000) {
    throw new RangeError("maxPendingUpgrades must be an integer between 1 and 1000.");
  }
  let pendingUpgrades = 0;
  let pendingMessagesAcrossGateway = 0;
  const pendingUpgradeSockets = new Set();
  if (!repository || typeof repository.getAccessIdentity !== "function") {
    throw new TypeError("A session repository with getAccessIdentity is required.");
  }
  for (const method of ["ensureDocument", "getDocumentSnapshot", "getDocumentState", "appendUpdate", "getUpdates", "compactDocument", "storeSnapshot"]) {
    if (typeof documentRepository?.[method] !== "function") {
      throw new TypeError(`A document repository with ${method} is required.`);
    }
  }
  for (const method of ["joinPresence", "leavePresence", "heartbeat", "listActive", "expireLeases", "removeGateway"]) {
    if (typeof presenceRepository?.[method] !== "function") {
      throw new TypeError(`A presence repository with ${method} is required.`);
    }
  }
  if (typeof gatewayId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(gatewayId)) {
    throw new TypeError("gatewayId must be a valid UUID.");
  }
  if (!Number.isSafeInteger(presenceLeaseMs) || presenceLeaseMs < 10_000 || presenceLeaseMs > 600_000) {
    throw new RangeError("presenceLeaseMs must be between 10000 and 600000 milliseconds.");
  }

  const configuredEventRateLimits = { ...DEFAULT_EVENT_RATE_LIMITS, ...eventRateLimits };
  for (const [type, limit] of Object.entries(configuredEventRateLimits)) {
    if (!Object.hasOwn(DEFAULT_EVENT_RATE_LIMITS, type)) {
      throw new TypeError(`Unsupported realtime event rate-limit type: ${type}.`);
    }
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10_000) {
      throw new RangeError(`Event rate limit for ${type} must be between 1 and 10000.`);
    }
  }

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_MESSAGE_BYTES,
    perMessageDeflate: false,
    clientTracking: true
  });
  const rooms = new Map();
  const knownPresenceBySession = new Map();
  const presenceSyncQueues = new Map();
  const pendingSessionConnections = new Map();
  const pendingUpgradeTasks = new Set();
  const pendingConnectionTasks = new Set();
  const socketCloseTasks = new Set();
  const socketCloseFailures = [];
  const pendingPersistenceTasks = new Set();
  const documents = new Map();
  const documentLoads = new Map();
  let isClosing = false;
  let outboxDispatchQueue = Promise.resolve();
  let documentEventsHealthy = typeof documentRepository.subscribe !== "function";
  let presenceEventsHealthy = typeof presenceRepository.subscribe !== "function";
  let closePromise;
  let gatewayCleanupPromise = Promise.resolve();
  let recoveryGeneration = 0;

  function trackPersistenceTask(task) {
    const tracked = Promise.resolve(task);
    pendingPersistenceTasks.add(tracked);
    void tracked.then(
      () => pendingPersistenceTasks.delete(tracked),
      () => pendingPersistenceTasks.delete(tracked)
    );
    return tracked;
  }

  async function drainPersistenceTasks() {
    while (pendingPersistenceTasks.size > 0) {
      await Promise.allSettled([...pendingPersistenceTasks]);
    }
  }

  function requestOutboxDispatch() {
    if (typeof dispatchOutbox !== "function") return;
    outboxDispatchQueue = outboxDispatchQueue.then(() => dispatchOutbox()).catch(() => {});
  }

  const documentKey = (sessionId, documentId) => JSON.stringify([sessionId, documentId]);

  function broadcastDocument(entry, envelope, except) {
    for (const peer of entry.subscribers) {
      if (peer !== except) safeSend(peer, envelope);
    }
  }

  function broadcast(sessionId, envelope, except) {
    for (const peer of rooms.get(sessionId) ?? []) {
      if (peer !== except && !peer.presenceInitializing) safeSend(peer, envelope);
    }
  }

  function sendToParticipant(sessionId, participantId, envelope) {
    let delivered = false;
    for (const peer of rooms.get(sessionId) ?? []) {
      if (peer.participantId === participantId && !peer.presenceInitializing) {
        delivered = safeSend(peer, envelope) || delivered;
      }
    }
    return delivered;
  }

  function applyPresenceSnapshot(sessionId, online, except) {
    const room = rooms.get(sessionId);
    if (!room || room.size === 0) {
      knownPresenceBySession.delete(sessionId);
      return;
    }
    let known = knownPresenceBySession.get(sessionId);
    if (!known) {
      known = new Map(online.map((item) => [item.participantId, item]));
      knownPresenceBySession.set(sessionId, known);
      return;
    }
    const active = new Map(online.map((item) => [item.participantId, item]));
    for (const [participantId, participant] of active) {
      const previous = known.get(participantId);
      if (!previous) {
        broadcast(sessionId, createEnvelope({
          type: "session.join", sessionId, senderId: participantId,
          payload: { participantId, displayName: participant.displayName }
        }), except);
      } else if (previous.role !== participant.role) {
        broadcast(sessionId, createEnvelope({
          type: "permission.changed", sessionId, senderId: "server",
          payload: { participantId, role: participant.role }
        }), except);
      }
      const activityChanged = previous &&
        (previous.state !== participant.state ||
          JSON.stringify(previous.cursor ?? null) !== JSON.stringify(participant.cursor ?? null));
      const hasInitialActivity = !previous &&
        (participant.state !== "active" || participant.cursor !== undefined);
      if (activityChanged || hasInitialActivity) {
        broadcast(sessionId, createEnvelope({
          type: "presence.update", sessionId, senderId: participantId,
          payload: {
            state: participant.state,
            ...(participant.cursor ? { cursor: participant.cursor } : {})
          }
        }), except);
      }
      known.set(participantId, participant);
    }
    for (const [participantId] of known) {
      if (active.has(participantId)) continue;
      known.delete(participantId);
      broadcast(sessionId, createEnvelope({
        type: "session.leave", sessionId, senderId: participantId,
        payload: { reason: "disconnected" }
      }), except);
    }
  }

  async function syncPresence(sessionId, except) {
    const previous = presenceSyncQueues.get(sessionId) ?? Promise.resolve();
    const operation = trackPersistenceTask(previous.then(async () => {
      const room = rooms.get(sessionId);
      if (!room || room.size === 0) {
        knownPresenceBySession.delete(sessionId);
        return;
      }
      const online = await presenceRepository.listActive({ sessionId });
      if (isClosing || rooms.get(sessionId) !== room) return [];
      applyPresenceSnapshot(sessionId, online, except);
      return online;
    }));
    const settled = operation.catch(() => {});
    presenceSyncQueues.set(sessionId, settled);
    try {
      return await operation;
    } finally {
      if (presenceSyncQueues.get(sessionId) === settled) presenceSyncQueues.delete(sessionId);
    }
  }

  async function syncDocumentAwareness(sessionId, documentId, except) {
    const entry = documents.get(documentKey(sessionId, documentId));
    if (!entry) return;
    // Notifications are wake-up signals and can be delivered concurrently.
    // Serialize authoritative snapshots per document so an older read cannot
    // overwrite a newer awareness state after completing out of order.
    const key = documentKey(sessionId, documentId);
    const operation = trackPersistenceTask((entry.awarenessQueue ?? Promise.resolve()).then(async () => {
      if (isClosing || documents.get(key) !== entry) return;
      const online = await presenceRepository.listAwareness({ sessionId, documentId });
      // Recovery can detach this replica while the authoritative read is in
      // flight. Never apply or broadcast a snapshot into a retired entry after
      // a new document generation has been admitted.
      if (isClosing || documents.get(key) !== entry) return;
      const active = new Map(online.map((item) => [item.participantId, item.state]));

      for (const [participantId] of entry.awareness) {
        if (active.has(participantId)) continue;
        entry.awareness.delete(participantId);
        broadcastDocument(entry, createEnvelope({
          type: "document.awareness.remove",
          sessionId,
          senderId: "server",
          payload: { documentId, participantId }
        }), except);
      }

      for (const item of online) {
        const previous = entry.awareness.get(item.participantId);
        if (previous && JSON.stringify(previous) === JSON.stringify(item.state)) continue;
        entry.awareness.set(item.participantId, item.state);
        broadcastDocument(entry, createEnvelope({
          type: "document.awareness",
          sessionId,
          senderId: item.participantId,
          payload: { documentId, state: item.state }
        }), except);
      }
    }));
    entry.awarenessQueue = operation.catch(() => {});
    return operation;
  }

  async function handlePresenceEvent(event) {
    if (isClosing || !presenceEventsHealthy) return;
    try {
      if (event.type === "session.closed") {
        for (const socket of wss.clients) {
          if (socket.sessionId === event.sessionId && socket.readyState === WebSocket.OPEN) {
            socket.close(1008, "Collaboration session was closed.");
          }
        }
        await syncPresence(event.sessionId);
      } else if (event.type === "participant.left") {
        for (const socket of wss.clients) {
          if (socket.sessionId === event.sessionId &&
              socket.participantId === event.participantId &&
              socket.readyState === WebSocket.OPEN) {
            socket.close(1008, "Session access was revoked.");
          }
        }
        await syncPresence(event.sessionId);
      } else if (event.type === "awareness") {
        await syncDocumentAwareness(event.sessionId, event.documentId);
      } else {
        await syncPresence(event.sessionId);
      }
    } catch {
      // A failed authoritative read means the gateway cannot safely publish
      // participant state; force clients to reconnect and rebuild snapshots.
      await closeRealtimeClientsForEventLoss();
    }
  }

  function removeGatewayPresence() {
    const cleanup = trackPersistenceTask(gatewayCleanupPromise.catch(() => {}).then(() =>
      presenceRepository.removeGateway({ gatewayId })
    ));
    gatewayCleanupPromise = cleanup;
    return cleanup;
  }

  function closeRealtimeClientsForEventLoss() {
    if (!isClosing) recoveryGeneration += 1;
    for (const socket of wss.clients) socket.terminate();
    rooms.clear();
    // A failure callback can run while a document write or durable fan-out
    // task is still using a cached replica. During normal recovery, evict it
    // immediately; during shutdown, preserve it until the persistence-task
    // drain completes and the final close path destroys every replica.
    if (!isClosing) {
      const retiredEntries = [...documents.values()];
      const inFlightLoads = [...documentLoads.values()];
      documents.clear();
      documentLoads.clear();
      knownPresenceBySession.clear();
      presenceSyncQueues.clear();

      // A recovery callback can be running inside one of these queues. Do not
      // await its own queue here: detach the replicas immediately, then retire
      // them asynchronously after all work admitted against them has settled.
      const retirement = Promise.allSettled([
        ...retiredEntries.flatMap((entry) => [
          entry.ready,
          entry.writeQueue,
          entry.awarenessQueue
        ].filter(Boolean)),
        ...inFlightLoads
      ]).then(() => {
        for (const entry of retiredEntries) entry.shared.destroy();
      });
      trackPersistenceTask(retirement);
    }
    // Serialize gateway-wide cleanup with both pending and future lease
    // registrations. Merely awaiting the current promise before joinPresence
    // leaves a race if cleanup is enqueued while joinPresence is in flight.
    // Keep failures observable to readiness checks. A later recovery attempt
    // starts after the failed attempt settles instead of inheriting a rejected
    // queue or silently reopening the gateway.
    const cleanup = trackPersistenceTask(removeGatewayPresence().then(() => {
      requestOutboxDispatch();
    }));
    gatewayCleanupPromise = cleanup;
    return cleanup;
  }

  async function getDocument(sessionId, documentId, create = false) {
    if (!documentEventsHealthy || isClosing) {
      throw new Error("Realtime event stream is unavailable.");
    }
    const key = documentKey(sessionId, documentId);
    const cached = documents.get(key);
    if (cached) {
      await cached.ready;
      return cached;
    }
    if (!create) return null;

    let loading = documentLoads.get(key);
    if (!loading) {
      const loadGeneration = recoveryGeneration;
      const sessionPrefix = `[${JSON.stringify(sessionId)},`;
      const loadedDocumentCount = [...documents.keys(), ...documentLoads.keys()]
        .filter((item) => item.startsWith(sessionPrefix)).length;
      if (loadedDocumentCount >= MAX_DOCUMENTS_PER_SESSION) {
        throw new RangeError("Session document limit reached.");
      }
      loading = trackPersistenceTask((async () => {
        const shared = createSharedDocument({ guid: key });
        try {
          await documentRepository.ensureDocument({ sessionId, documentId });
          const state = await documentRepository.getDocumentState({ sessionId, documentId });
          if (state?.snapshot) shared.applySnapshot(state.snapshot);
          const updates = state?.updates ?? [];
          for (const record of updates) shared.applyUpdate(record.update);
          if (isClosing || !documentEventsHealthy || !presenceEventsHealthy ||
              loadGeneration !== recoveryGeneration) {
            throw new Error("Realtime event stream is unavailable.");
          }

          const latestSequence = updates.at(-1)?.sequence ?? state?.sequence ?? 0;
          const replayBytes = updates.reduce((total, record) => total + record.update.byteLength, 0);
          if (updates.length >= SNAPSHOT_COMPACT_UPDATE_THRESHOLD ||
              replayBytes >= SNAPSHOT_COMPACT_BYTES_THRESHOLD) {
            await documentRepository.compactDocument({
              sessionId,
              documentId,
              snapshot: shared.encodeState(),
              throughSequence: latestSequence
            });
            requestOutboxDispatch();
          }
          // Recovery may begin while compaction is in flight. Never publish a
          // replica loaded under the old event-stream generation afterwards.
          if (isClosing || !documentEventsHealthy || !presenceEventsHealthy ||
              loadGeneration !== recoveryGeneration) {
            throw new Error("Realtime event stream is unavailable.");
          }

          const entry = {
            shared,
            subscribers: new Set(),
            awareness: new Map(),
            writeQueue: Promise.resolve(),
            ready: null,
            updatesSinceSnapshot: updates.length >= SNAPSHOT_COMPACT_UPDATE_THRESHOLD ||
              replayBytes >= SNAPSHOT_COMPACT_BYTES_THRESHOLD ? 0 : updates.length,
            bytesSinceSnapshot: updates.length >= SNAPSHOT_COMPACT_UPDATE_THRESHOLD ||
              replayBytes >= SNAPSHOT_COMPACT_BYTES_THRESHOLD ? 0 : replayBytes,
            lastSequence: latestSequence
          };

          // Publish the entry before the authoritative reconciliation read.
          // A commit before registration is included by this read; a commit
          // after registration is queued behind this readiness barrier.
          entry.ready = enqueueDocumentWrite(entry, async () => {
            const reconciled = await documentRepository.getDocumentState({ sessionId, documentId });
            if (!reconciled) throw new Error("Committed document state is missing.");
            if (reconciled.snapshot) shared.applySnapshot(reconciled.snapshot);
            for (const record of reconciled.updates ?? []) shared.applyUpdate(record.update);
            const reconciledSequence = reconciled.updates?.at(-1)?.sequence ?? reconciled.sequence ?? 0;
            entry.lastSequence = Math.max(entry.lastSequence, reconciledSequence);
          });
          documents.set(key, entry);
          try {
            await entry.ready;
          } catch (error) {
            documents.delete(key);
            throw error;
          }
          return entry;
        } catch (error) {
          shared.destroy();
          throw error;
        }
      })().finally(() => {
        if (documentLoads.get(key) === loading) documentLoads.delete(key);
      }));
      documentLoads.set(key, loading);
    }
    return loading;
  }

  async function handleCommittedDocumentEvent(event) {
    const entry = documents.get(documentKey(event.sessionId, event.documentId));
    if (!entry || event.sequence <= entry.lastSequence || isClosing) return;
    entry.writeQueue = entry.writeQueue.then(async () => {
      if (isClosing || event.sequence <= entry.lastSequence) return;
      const stateVector = entry.shared.encodeStateVector();
      const state = await documentRepository.getDocumentState({
        sessionId: event.sessionId, documentId: event.documentId
      });
      if (!state) throw new Error("Committed document state is missing.");
      if (state.snapshot) entry.shared.applySnapshot(state.snapshot);
      for (const record of state.updates) entry.shared.applyUpdate(record.update);
      const latestSequence = state.updates.at(-1)?.sequence ?? state.sequence ?? 0;
      if (latestSequence < event.sequence) {
        throw new Error("Committed document event is ahead of the durable journal.");
      }
      const update = entry.shared.encodeUpdateSince(stateVector);
      entry.lastSequence = Math.max(entry.lastSequence, latestSequence);
      if (update.byteLength > 0) {
        const vector = entry.shared.encodeStateVector();
        if (update.byteLength > 16 * 1024 * 1024 || vector.byteLength > 64 * 1024) {
          throw new RangeError("Distributed document update exceeds synchronization limits.");
        }
        if (update.byteLength > 64 * 1024) {
          for (const peer of [...entry.subscribers]) {
            if (peer.readyState === WebSocket.OPEN) {
              await sendChunkedTransfer(peer, {
                sessionId: event.sessionId, senderId: "server", documentId: event.documentId,
                bytes: update, syncStateVectorBase64: encode(vector)
              });
            }
          }
        } else {
          broadcastDocument(entry, createEnvelope({
            type: "document.update",
            sessionId: event.sessionId,
            senderId: "server",
            payload: {
              documentId: event.documentId,
              updateBase64: encode(update),
              serverSequence: latestSequence
            }
          }));
        }
      }
    }).catch(async (error) => {
      // Keep the failure reason in server logs without exposing storage details
      // to clients. A replica that cannot apply a committed event must stop
      // serving potentially divergent state.
      // Error objects may contain database URLs, document identifiers, or
      // provider details. Keep this operational log deliberately non-sensitive.
      process.stderr.write("Realtime document fan-out failed; affected replicas were evicted." +
        String.fromCharCode(10));
      // The cached replica is no longer trustworthy. Closing only its current
      // subscribers would leave it in the document cache, allowing a reconnect
      // to receive stale state. Evict all gateway replicas and force clients to
      // rebuild from the authoritative repository on their next connection.
      await closeRealtimeClientsForEventLoss();
    });
    entry.writeQueue = trackPersistenceTask(entry.writeQueue);
    await entry.writeQueue;
  }

  async function removeDocumentAwareness(entry, sessionId, documentId, connectionId) {
    if (!connectionId) return;
    await presenceRepository.removeAwareness({ gatewayId, connectionId, documentId });
    await syncDocumentAwareness(sessionId, documentId);
  }

  async function closeSocketDocuments(socket) {
    socket.transferAssembler?.close();
    const removals = [];
    for (const documentId of socket.documentIds ?? []) {
      const entry = documents.get(documentKey(socket.sessionId, documentId));
      if (!entry) continue;
      entry.subscribers.delete(socket);
      removals.push(removeDocumentAwareness(
        entry, socket.sessionId, documentId, socket.presenceConnectionId
      ));
    }
    socket.documentIds?.clear();
    const results = await Promise.allSettled(removals);
    if (results.some((result) => result.status === "rejected")) {
      await closeRealtimeClientsForEventLoss();
    }
  }

  async function cleanupUninitializedSocket(socket, sessionId, connectionId) {
    const currentRoom = rooms.get(sessionId);
    currentRoom?.delete(socket);
    if (currentRoom?.size === 0) {
      rooms.delete(sessionId);
      knownPresenceBySession.delete(sessionId);
    }
    if (connectionId) {
      await presenceRepository.leavePresence({ gatewayId, connectionId }).catch(() => {});
      requestOutboxDispatch();
    }
  }

  function enqueueDocumentWrite(entry, operation) {
    const result = trackPersistenceTask(entry.writeQueue.then(operation));
    entry.writeQueue = result.catch(() => {});
    return result;
  }

  function allowEventOperation(socket, type) {
    const limit = configuredEventRateLimits[type];
    if (limit === undefined) return true;
    const now = Date.now();
    socket.eventRate ??= new Map();
    let bucket = socket.eventRate.get(type);
    if (!bucket || now - bucket.startedAt >= 60_000) {
      bucket = { startedAt: now, count: 0 };
      socket.eventRate.set(type, bucket);
    }
    if (bucket.count >= limit) return false;
    bucket.count += 1;
    return true;
  }

  function allowTransferOperation(socket, kind) {
    const now = Date.now();
    if (!socket.transferRate || now - socket.transferRate.startedAt >= 60_000) {
      socket.transferRate = { startedAt: now, starts: 0, chunks: 0, controls: 0 };
    }
    const rate = socket.transferRate;
    if (kind === "start") return ++rate.starts <= 8;
    if (kind === "chunk") return ++rate.chunks <= 400;
    return ++rate.controls <= 32;
  }

  function sendProtocolError(socket, sessionId, code, message, details = {}) {
    safeSend(socket, createEnvelope({
      type: "protocol.error",
      sessionId,
      senderId: "server",
      payload: { code, message, ...details }
    }));
  }

  function correlatedOperationDetails(message) {
    if (message.type === "document.update" && typeof message.payload?.operationId === "string") {
      return { operationId: message.payload.operationId };
    }
    if (message.type.startsWith("document.transfer.") && typeof message.payload?.transferId === "string") {
      return { transferId: message.payload.transferId };
    }
    return {};
  }

  async function handleDocumentMessage(socket, message, participant) {
    const { type, payload } = message;
    const { documentId } = payload;
    if (type === "document.open") {
      const entry = await getDocument(socket.sessionId, documentId, true);
      if (socket.readyState !== WebSocket.OPEN) return;
      await entry.writeQueue;
      if (socket.readyState !== WebSocket.OPEN) {
        return;
      }
      await syncDocumentAwareness(socket.sessionId, documentId);
      if (socket.readyState !== WebSocket.OPEN) return;
      entry.subscribers.add(socket);
      socket.documentIds.add(documentId);
      const state = entry.shared.encodeState();
      const vector = entry.shared.encodeStateVector();
      if (vector.byteLength > 64 * 1024 || state.byteLength > 16 * 1024 * 1024) {
        entry.subscribers.delete(socket);
        socket.documentIds.delete(documentId);
        sendProtocolError(socket, socket.sessionId, "DOCUMENT_TOO_LARGE", "Document state exceeds the configured synchronization limit.");
        return;
      }
      if (state.byteLength > 64 * 1024) {
        await sendChunkedTransfer(socket, {
          sessionId: socket.sessionId, senderId: "server", documentId,
          bytes: state, syncStateVectorBase64: encode(vector)
        });
      } else {
        safeSend(socket, createEnvelope({
          type: "document.sync.response",
          sessionId: socket.sessionId,
          senderId: "server",
          payload: { documentId, stateVectorBase64: encode(vector), updateBase64: encode(state) }
        }));
      }
      for (const [participantId, state] of entry.awareness) {
        if (participantId === socket.participantId) continue;
        safeSend(socket, createEnvelope({
          type: "document.awareness",
          sessionId: socket.sessionId,
          senderId: participantId,
          payload: { documentId, state }
        }));
      }
      return;
    }

    const entry = documents.get(documentKey(socket.sessionId, documentId));
    if (!entry || !socket.documentIds.has(documentId) || !entry.subscribers.has(socket)) {
      sendProtocolError(socket, socket.sessionId, "DOCUMENT_NOT_OPEN", "Open the document before sending document messages.");
      return;
    }

    if (type === "document.sync.request") {
      await entry.writeQueue;
      const update = entry.shared.encodeUpdateSince(decode(payload.stateVectorBase64));
      const vector = entry.shared.encodeStateVector();
      if (vector.byteLength > 64 * 1024 || update.byteLength > 16 * 1024 * 1024) {
        sendProtocolError(socket, socket.sessionId, "DOCUMENT_TOO_LARGE", "Document synchronization exceeds the configured limit.");
        return;
      }
      if (update.byteLength > 64 * 1024) {
        await sendChunkedTransfer(socket, {
          sessionId: socket.sessionId, senderId: "server", documentId,
          bytes: update, syncStateVectorBase64: encode(vector)
        });
      } else {
        safeSend(socket, createEnvelope({
          type: "document.sync.response",
          sessionId: socket.sessionId,
          senderId: "server",
          payload: { documentId, stateVectorBase64: encode(vector), updateBase64: encode(update) }
        }));
      }
      return;
    }

    if (type === "document.update") {
      if (participant.role === "viewer") {
        sendProtocolError(socket, socket.sessionId, "READ_ONLY", "Viewer participants cannot modify documents.",
          payload.operationId ? { operationId: payload.operationId } : {});
        return;
      }
      const update = decode(payload.updateBase64);
      const operationId = payload.operationId;
      const updateId = operationId
        ? createHash("sha256").update(`${participant.id}:${operationId}`).digest("hex")
        : createHash("sha256").update(`${participant.id}:${message.messageId}`).digest("hex");

      await enqueueDocumentWrite(entry, async () => {
        // Validate against a temporary copy before committing bytes to durable storage.
        const candidate = createSharedDocument({ guid: documentKey(socket.sessionId, documentId) });
        try {
          candidate.applyUpdate(entry.shared.encodeState());
          candidate.applyUpdate(update);
        } finally {
          candidate.destroy();
        }

        let stored;
        try {
          stored = await documentRepository.appendUpdate({
            sessionId: socket.sessionId,
            documentId,
            updateId,
            update,
            expectedSequence: entry.lastSequence,
            participantId: participant.id
          });
        } catch (error) {
          if (operationId) {
            safeSend(socket, createEnvelope({
              type: "document.update.rejected",
              sessionId: socket.sessionId,
              senderId: "server",
              payload: {
                documentId,
                operationId,
                code: /stale|sequence/i.test(error.message) ? "DOCUMENT_STALE" : "PERSISTENCE_FAILED",
                message: "The document update was not confirmed as persisted. Keep it pending and retry after resolving the error."
              }
            }));
          } else {
            const stale = /stale|sequence/i.test(error.message);
            sendProtocolError(
              socket,
              socket.sessionId,
              stale ? "DOCUMENT_STALE" : "DOCUMENT_PERSISTENCE_FAILED",
              stale
                ? "The document replica is stale and must synchronize with the newer document version before writing."
                : "The document update could not be persisted."
            );
          }
          return;
        }
        let outboundUpdate = update;
        let outboundSequence = stored.sequence;
        let outboundSenderId = participant.id;
        if (stored.duplicate) {
          // An idempotent retry can arrive at a gateway whose replica missed
          // other committed updates. Reconcile the complete durable state
          // before acknowledging the original operation or notifying peers.
          const stateVector = entry.shared.encodeStateVector();
          const durable = await documentRepository.getDocumentState({
            sessionId: socket.sessionId, documentId
          });
          if (!durable) throw new Error("Committed document state is missing.");
          if (durable.snapshot) entry.shared.applySnapshot(durable.snapshot);
          for (const record of durable.updates ?? []) entry.shared.applyUpdate(record.update);
          const latestSequence = durable.updates?.at(-1)?.sequence ?? durable.sequence ?? 0;
          if (latestSequence < stored.sequence) {
            throw new Error("Duplicate document receipt is ahead of the durable document state.");
          }
          entry.lastSequence = Math.max(entry.lastSequence, latestSequence);
          outboundSequence = latestSequence;
          outboundSenderId = "server";
          outboundUpdate = entry.shared.encodeUpdateSince(stateVector);
        } else {
          entry.shared.applyUpdate(update, socket);
          entry.lastSequence = stored.sequence;
          entry.updatesSinceSnapshot += 1;
          entry.bytesSinceSnapshot += update.byteLength;
          if (entry.updatesSinceSnapshot >= SNAPSHOT_COMPACT_UPDATE_THRESHOLD ||
              entry.bytesSinceSnapshot >= SNAPSHOT_COMPACT_BYTES_THRESHOLD) {
            await documentRepository.compactDocument({
              sessionId: socket.sessionId,
              documentId,
              snapshot: entry.shared.encodeState(),
              throughSequence: entry.lastSequence
            });
            entry.updatesSinceSnapshot = 0;
            entry.bytesSinceSnapshot = 0;
          }
        }
        requestOutboxDispatch();

        if (operationId) {
          safeSend(socket, createEnvelope({
            type: "document.update.ack",
            sessionId: socket.sessionId,
            senderId: "server",
            payload: { documentId, operationId, serverSequence: stored.sequence }
          }));
        }

        if (outboundUpdate.byteLength > 0) {
          if (outboundUpdate.byteLength > 64 * 1024) {
            for (const peer of [...entry.subscribers]) {
              if (peer !== socket && peer.readyState === WebSocket.OPEN) {
                await sendChunkedTransfer(peer, {
                  sessionId: socket.sessionId, senderId: outboundSenderId,
                  documentId, bytes: outboundUpdate
                });
              }
            }
          } else {
            broadcastDocument(entry, createEnvelope({
              type: "document.update",
              sessionId: socket.sessionId,
              senderId: outboundSenderId,
              payload: stored.duplicate
                ? { documentId, updateBase64: encode(outboundUpdate), serverSequence: outboundSequence }
                : payload
            }), socket);
          }
        }
      });
      return;
    }

    if (type === "document.transfer.start") {
      if (payload.syncStateVectorBase64 !== undefined) {
        sendProtocolError(socket, socket.sessionId, "INVALID_TRANSFER_DIRECTION", "Clients cannot initiate server synchronization transfers.", { transferId: payload.transferId });
        return;
      }
      if (!allowTransferOperation(socket, "start")) {
        sendProtocolError(socket, socket.sessionId, "RATE_LIMITED", "Too many document transfers; retry later.", { transferId: payload.transferId });
        return;
      }
      if (participant.role === "viewer") {
        sendProtocolError(socket, socket.sessionId, "READ_ONLY", "Viewer participants cannot modify documents.", { transferId: payload.transferId });
        return;
      }
      socket.transferAssembler.start(payload);
      return;
    }

    if (type === "document.transfer.chunk") {
      if (!allowTransferOperation(socket, "chunk")) {
        sendProtocolError(socket, socket.sessionId, "RATE_LIMITED", "Too many document chunks; retry later.", { transferId: payload.transferId });
        return;
      }
      if (participant.role === "viewer") {
        // A transfer may have been started while this participant was an
        // editor. Release its reserved memory as soon as the downgraded
        // participant attempts to continue it.
        try { socket.transferAssembler.abort(payload); } catch { /* no matching active transfer */ }
        sendProtocolError(socket, socket.sessionId, "READ_ONLY", "Viewer participants cannot modify documents.", { transferId: payload.transferId });
        return;
      }
      socket.transferAssembler.addChunk(payload);
      return;
    }

    if (type === "document.transfer.abort") {
      if (!allowTransferOperation(socket, "control")) {
        sendProtocolError(socket, socket.sessionId, "RATE_LIMITED", "Too many transfer control messages; retry later.", { transferId: payload.transferId });
        return;
      }
      socket.transferAssembler.abort(payload);
      return;
    }

    if (type === "document.transfer.complete") {
      if (!allowTransferOperation(socket, "control")) {
        sendProtocolError(socket, socket.sessionId, "RATE_LIMITED", "Too many transfer control messages; retry later.", { transferId: payload.transferId });
        return;
      }
      if (participant.role === "viewer") {
        // Do not retain a fully assembled snapshot after write permission was
        // revoked while the transfer was in progress.
        try { socket.transferAssembler.abort(payload); } catch { /* no matching active transfer */ }
        sendProtocolError(socket, socket.sessionId, "READ_ONLY", "Viewer participants cannot modify documents.", { transferId: payload.transferId });
        return;
      }
      const transferredUpdate = socket.transferAssembler.complete(payload);
      await enqueueDocumentWrite(entry, async () => {
        const candidate = createSharedDocument({ guid: documentKey(socket.sessionId, documentId) });
        try {
          candidate.applyUpdate(entry.shared.encodeState());
          candidate.applySnapshot(transferredUpdate);
          const snapshot = candidate.encodeState();
          let stored;
          try {
            stored = await documentRepository.storeSnapshot({
              sessionId: socket.sessionId,
              documentId,
              transferId: payload.transferId,
              update: transferredUpdate,
              snapshot,
              expectedSequence: entry.lastSequence,
              participantId: participant.id
            });
          } catch (error) {
            const terminalRejection = error instanceof TypeError || error instanceof RangeError ||
              /different payload|replica is stale|has not been initialized/i.test(error?.message ?? "");
            try {
              if (terminalRejection) socket.transferAssembler.abort(payload);
              else socket.transferAssembler.retry(payload);
            } catch { /* socket may already be closing */ }
            throw error;
          }
          // The assembler owns the verified bytes until the repository confirms
          // its atomic snapshot + receipt transaction. On transient persistence
          // failure, the queued operation rejects but the transfer remains
          // retryable until its bounded inactivity timeout or an explicit abort.
          try {
            socket.transferAssembler.commit(payload);
          } catch (error) {
            // A disconnect closes the per-socket assembler and releases its
            // reservation, but it must not roll back a snapshot already
            // committed by the repository. Continue updating this gateway's
            // replica and dispatching the durable event; the sender will
            // recover the missing ACK by replaying the same operation ID.
            if (socket.readyState === WebSocket.OPEN) throw error;
          }
          requestOutboxDispatch();
          safeSend(socket, createEnvelope({
            type: "document.transfer.ack",
            sessionId: socket.sessionId,
            senderId: "server",
            payload: { documentId, transferId: payload.transferId }
          }));
          // A snapshot commit is a new durable document revision, even
          // when its transfer receipt is an idempotent replay. Keep this
          // gateway's sequence aligned before later writes are admitted.
          entry.lastSequence = Math.max(entry.lastSequence, stored.sequence);
          entry.shared.applySnapshot(transferredUpdate);
          if (stored.stored) {
            entry.updatesSinceSnapshot = 0;
            entry.bytesSinceSnapshot = 0;
          }
        } finally {
          candidate.destroy();
        }

        for (const peer of [...entry.subscribers]) {
          if (peer === socket || peer.readyState !== WebSocket.OPEN) continue;
          await sendChunkedTransfer(peer, {
            sessionId: socket.sessionId,
            senderId: participant.id,
            documentId,
            bytes: transferredUpdate
          });
        }
      });
      return;
    }

    if (type === "document.awareness.remove") {
      sendProtocolError(socket, socket.sessionId, "INVALID_AWARENESS_OPERATION", "Clients cannot remove another participant awareness state.");
      return;
    }

    if (type === "document.awareness") {
      const stored = await presenceRepository.setAwareness({
        gatewayId,
        connectionId: socket.presenceConnectionId,
        sessionId: socket.sessionId,
        participantId: participant.id,
        documentId,
        state: payload.state
      });
      if (!stored) {
        sendProtocolError(socket, socket.sessionId, "PRESENCE_EXPIRED", "Realtime presence expired; reconnect before publishing awareness.");
        socket.close(1008, "Realtime presence lease expired.");
        return;
      }
      // Route local writes through the same serialized authoritative snapshot
      // queue as remote notifications. A read started before this commit must
      // never overwrite the newer state in the gateway's awareness cache.
      await syncDocumentAwareness(socket.sessionId, documentId, socket);
      return;
    }

    if (type === "document.close") {
      entry.subscribers.delete(socket);
      try {
        await removeDocumentAwareness(entry, socket.sessionId, documentId, socket.presenceConnectionId);
      } catch (error) {
        closeRealtimeClientsForEventLoss();
        throw error;
      }
      socket.transferAssembler.abortDocument(documentId);
      socket.documentIds.delete(documentId);
    }
  }
  function handleTerminalMessage(socket, message, participant, session) {
    const { type, payload } = message;
    if (!terminalEnabled) {
      sendProtocolError(socket, socket.sessionId, "TERMINAL_DISABLED", "Shared terminal is disabled by this deployment.");
      return;
    }
    const owner = session.participants.find((item) => item.role === "owner");
    if (!owner) {
      sendProtocolError(socket, socket.sessionId, "TERMINAL_HOST_UNAVAILABLE", "The session owner is unavailable.");
      return;
    }

    const sendToOwner = (forwardedType = type, forwardedPayload = payload) => {
      const envelope = createEnvelope({
        type: forwardedType,
        sessionId: socket.sessionId,
        senderId: participant.id,
        payload: forwardedPayload
      });
      if (!sendToParticipant(socket.sessionId, owner.id, envelope)) {
        sendProtocolError(socket, socket.sessionId, "TERMINAL_HOST_OFFLINE", "The session owner is not connected.");
      }
    };
    const sendToEditor = (recipientParticipantId) => {
      const recipient = session.participants.find((item) =>
        item.id === recipientParticipantId && item.role === "editor"
      );
      if (!recipient) {
        sendProtocolError(socket, socket.sessionId, "TERMINAL_RECIPIENT_INVALID", "Terminal recipient must be an active editor.");
        return;
      }
      const envelope = createEnvelope({
        type,
        sessionId: socket.sessionId,
        senderId: participant.id,
        payload
      });
      if (!sendToParticipant(socket.sessionId, recipient.id, envelope)) {
        sendProtocolError(socket, socket.sessionId, "TERMINAL_RECIPIENT_OFFLINE", "The terminal recipient is not connected.");
      }
    };

    if (type === "terminal.request") {
      if (participant.role !== "editor") {
        sendProtocolError(socket, socket.sessionId, "TERMINAL_ROLE_DENIED", "Only editors can request terminal access.");
        return;
      }
      sendToOwner();
      return;
    }

    if (["terminal.grant", "terminal.deny", "terminal.output", "terminal.exit"].includes(type)) {
      if (participant.role !== "owner") {
        sendProtocolError(socket, socket.sessionId, "TERMINAL_HOST_ONLY", "Only the session owner can send this terminal event.");
        return;
      }
      if (type === "terminal.grant" || type === "terminal.output" || type === "terminal.exit") {
        if (type === "terminal.grant") {
          const expiry = Date.parse(payload.expiresAt);
          if (!Number.isFinite(expiry) || expiry <= Date.now() || expiry - Date.now() > 60 * 60 * 1000) {
            sendProtocolError(socket, socket.sessionId, "TERMINAL_GRANT_EXPIRY", "Terminal grants must expire within one hour.");
            return;
          }
        }
        sendToEditor(payload.recipientParticipantId);
        return;
      }
      sendToEditor(payload.recipientParticipantId);
      return;
    }

    if (type === "terminal.input" || type === "terminal.resize") {
      if (participant.role !== "editor") {
        sendProtocolError(socket, socket.sessionId, "TERMINAL_ROLE_DENIED", "Only editors can send terminal input or resize requests.");
        return;
      }
      sendToOwner();
      return;
    }

    if (type === "terminal.close") {
      if (participant.role === "owner") {
        if (!payload.recipientParticipantId ||
            !["host-closed", "session-ended", "revoked"].includes(payload.reasonCode)) {
          sendProtocolError(socket, socket.sessionId, "TERMINAL_CLOSE_INVALID", "Owner terminal close requires a recipient and host close reason.");
          return;
        }
        sendToEditor(payload.recipientParticipantId);
        return;
      }
      if (participant.role === "editor") {
        if (payload.recipientParticipantId !== undefined || !payload.grantId ||
            payload.reasonCode !== "participant-closed") {
          sendProtocolError(socket, socket.sessionId, "TERMINAL_CLOSE_INVALID", "Participant terminal close must reference its grant.");
          return;
        }
        sendToOwner();
        return;
      }
      sendProtocolError(socket, socket.sessionId, "TERMINAL_ROLE_DENIED", "Viewers cannot close shared terminals.");
    }
  }

  async function handleConnection(socket, identity, session, accessTokenHash) {
    const participant = session.participants.find((item) => item.id === identity.participantId);
    if (!participant || session.status !== "active") {
      socket.close(1008, "Session participant is no longer active.");
      return;
    }

    // handleConnection runs after the WebSocket handshake; account for this
    // pending client in the global cap before registering room/presence state.
    if (wss.clients.size > maxTotalConnections) {
      socket.close(1013, "Realtime gateway connection limit reached.");
      return;
    }
    const pendingForSession = pendingSessionConnections.get(identity.sessionId) ?? 0;
    const existingRoom = rooms.get(identity.sessionId);
    if ((existingRoom?.size ?? 0) + pendingForSession >= maxConnectionsPerSession) {
      socket.close(1013, "Session connection limit reached.");
      return;
    }
    pendingSessionConnections.set(identity.sessionId, pendingForSession + 1);
    const connectionId = randomUUID();
    let leaseCreated = false;
    try {
      // Queue registration itself, not just a wait before it. A cleanup
      // scheduled during joinPresence must run after this registration; a
      // registration scheduled during cleanup must run after that cleanup.
      const registration = gatewayCleanupPromise.then(async () => {
        if (isClosing || socket.readyState !== WebSocket.OPEN) return false;
        await presenceRepository.joinPresence({
          gatewayId, connectionId, sessionId: identity.sessionId,
          participantId: participant.id, displayName: participant.displayName,
          role: participant.role, leaseMs: presenceLeaseMs,
          maxConnectionsPerSession, maxTotalConnections
        });
        return true;
      });
      gatewayCleanupPromise = registration.then(() => undefined, () => undefined);
      let registered;
      try {
        registered = await registration;
      } catch (error) {
        if (error?.code === "PRESENCE_CAPACITY_REACHED") {
          socket.close(1013, error.scope === "session"
            ? "Session connection limit reached."
            : "Global connection limit reached.");
          return;
        }
        if (error?.code === "PRESENCE_SESSION_UNAVAILABLE") {
          socket.close(1008, "Session or participant is no longer active.");
          return;
        }
        throw error;
      }
      if (!registered) return;
      leaseCreated = true;
      requestOutboxDispatch();
      if (socket.readyState !== WebSocket.OPEN) {
        await presenceRepository.leavePresence({ gatewayId, connectionId });
        requestOutboxDispatch();
        return;
      }
      let room = rooms.get(identity.sessionId);
      if (!room) rooms.set(identity.sessionId, room = new Set());
      socket.presenceInitializing = true;
      room.add(socket);
      socket.isAlive = true;
      socket.sessionId = identity.sessionId;
      socket.participantId = participant.id;
      socket.accessTokenHash = accessTokenHash;
      socket.presenceConnectionId = connectionId;
      socket.messageQueue = Promise.resolve();
      socket.pendingMessages = 0;
      socket.documentIds = new Set();
      socket.transferAssembler = new DocumentTransferAssembler();

      const online = await syncPresence(identity.sessionId, socket);
      if (socket.readyState !== WebSocket.OPEN) {
        await cleanupUninitializedSocket(socket, identity.sessionId, leaseCreated ? connectionId : null);
        return;
      }
      safeSend(socket, {
        type: "session.snapshot", protocolVersion: 1,
        sessionId: identity.sessionId, participantId: participant.id, participants: online
      });
      socket.presenceInitializing = false;
      await syncPresence(identity.sessionId);
      // The close event may have fired while the second authoritative presence
      // read was pending, before the socket's close listener is installed below.
      if (socket.readyState !== WebSocket.OPEN) {
        await cleanupUninitializedSocket(socket, identity.sessionId, leaseCreated ? connectionId : null);
        return;
      }
    } catch {
      await cleanupUninitializedSocket(socket, identity.sessionId, leaseCreated ? connectionId : null);
      if (socket.readyState !== WebSocket.CLOSED) {
        socket.close(1011, "Could not register realtime presence.");
      }
      return;
    } finally {
      const remaining = (pendingSessionConnections.get(identity.sessionId) ?? 1) - 1;
      if (remaining > 0) pendingSessionConnections.set(identity.sessionId, remaining);
      else pendingSessionConnections.delete(identity.sessionId);
    }

    socket.on("pong", () => { socket.isAlive = true; });
    socket.on("message", (data, isBinary) => {
      if (isBinary || data.length > MAX_MESSAGE_BYTES) {
        socket.close(1009, "Message too large or binary frames are unsupported.");
        return;
      }
      let message;
      try { message = JSON.parse(data.toString()); }
      catch { socket.close(1007, "Invalid JSON message."); return; }

      if (!message || message.sessionId !== identity.sessionId ||
          !validateEnvelope(message).valid) {
        socket.close(1008, "Unsupported or invalid realtime message.");
        return;
      }
      if (message.type === "document.update" && message.payload.serverSequence !== undefined) {
        socket.close(1008, "Clients cannot submit server-sequenced document updates.");
        return;
      }

      if (!message.type.startsWith("document.transfer.") && !allowEventOperation(socket, message.type)) {
        sendProtocolError(socket, identity.sessionId, "RATE_LIMITED", "Realtime event rate limit exceeded.",
          correlatedOperationDetails(message));
        return;
      }
      if (socket.pendingMessages >= MAX_PENDING_MESSAGES_PER_SOCKET ||
          pendingMessagesAcrossGateway >= maxPendingMessagesPerGateway) {
        socket.close(1013, "Realtime message queue is full.");
        return;
      }
      socket.pendingMessages += 1;
      pendingMessagesAcrossGateway += 1;

      // Preserve message order while refreshing the participant's current role
      // and access grant. This prevents a connected editor from retaining stale
      // permissions after an owner changes its role or the participant leaves.
      socket.messageQueue = socket.messageQueue.then(async () => {
        if (socket.readyState !== WebSocket.OPEN) return;
        const currentIdentity = await repository.getAccessIdentity(socket.accessTokenHash);
        const currentSession = currentIdentity?.sessionId === socket.sessionId &&
          currentIdentity?.participantId === socket.participantId
          ? await repository.getSession(socket.sessionId) : null;
        const currentParticipant = currentSession?.status === "active"
          ? currentSession.participants.find((item) => item.id === socket.participantId)
          : null;
        if (!currentIdentity || !currentParticipant) {
          socket.close(1008, "Session access was revoked or participant is no longer active.");
          return;
        }

        const distributedRateLimitEventType =
          message.type === "document.transfer.abort" || message.type === "document.transfer.complete"
            ? "document.transfer.control" : message.type;
        const distributedRateLimit = configuredEventRateLimits[distributedRateLimitEventType];
        if (distributedRateLimit !== undefined) {
          const allowed = await presenceRepository.consumeRateLimit({
            sessionId: identity.sessionId,
            participantId: currentParticipant.id,
            eventType: distributedRateLimitEventType,
            limit: distributedRateLimit
          });
          if (!allowed) {
            sendProtocolError(socket, identity.sessionId, "RATE_LIMITED",
              "Realtime participant rate limit exceeded across gateways.",
              correlatedOperationDetails(message));
            return;
          }
        }

        if (message.type === "presence.update") {
          const stored = await presenceRepository.setActivity({
            gatewayId,
            connectionId: socket.presenceConnectionId,
            sessionId: identity.sessionId,
            participantId: currentParticipant.id,
            state: message.payload.state,
            cursor: message.payload.cursor
          });
          if (!stored) {
            sendProtocolError(socket, identity.sessionId, "PRESENCE_EXPIRED",
              "Realtime presence expired; reconnect before publishing activity.");
            socket.close(1008, "Realtime presence lease expired.");
            return;
          }
          await syncPresence(identity.sessionId);
          return;
        }
        if (message.type.startsWith("document.")) {
          if (message.type === "document.sync.response") {
            socket.close(1008, "Clients cannot send server synchronization responses.");
            return;
          }
          await handleDocumentMessage(socket, message, currentParticipant);
          return;
        }
        if (message.type.startsWith("terminal.")) {
          handleTerminalMessage(socket, message, currentParticipant, currentSession);
          return;
        }
        socket.close(1008, "Message type is not accepted from clients.");
      }).catch((error) => {
        if (socket.readyState !== WebSocket.OPEN) return;
        const staleReplica = error instanceof Error &&
          error.message.startsWith("Document replica is stale;");
        sendProtocolError(socket, identity.sessionId,
          staleReplica ? "DOCUMENT_STALE" : "DOCUMENT_OPERATION_FAILED",
          staleReplica
            ? "A newer document version was committed by another gateway instance. Reopen the collaboration document and synchronize before retrying."
            : error instanceof RangeError ? error.message : "Document operation rejected.",
          correlatedOperationDetails(message));
      }).finally(() => {
        socket.pendingMessages = Math.max(0, socket.pendingMessages - 1);
        pendingMessagesAcrossGateway = Math.max(0, pendingMessagesAcrossGateway - 1);
      });
    });

    socket.on("close", () => {
      // A close event does not await an async EventEmitter listener. Track the
      // cleanup explicitly so the gateway cannot release PostgreSQL while
      // document-awareness or presence cleanup is still using the pool.
      const cleanupTask = (async () => {
        // Finish messages already admitted before removing the socket's
        // document and presence state.
        await socket.messageQueue?.catch(() => {});
        await closeSocketDocuments(socket);
        const currentRoom = rooms.get(identity.sessionId);
        currentRoom?.delete(socket);
        if (currentRoom?.size === 0) {
          rooms.delete(identity.sessionId);
          knownPresenceBySession.delete(identity.sessionId);
        }
        if (socket.presenceConnectionId) {
          await presenceRepository.leavePresence({
            gatewayId, connectionId: socket.presenceConnectionId
          }).then(requestOutboxDispatch).catch(() => {
            // Expiring leases recover presence if the database is unavailable during close.
          });
        }
      })();
      socketCloseTasks.add(cleanupTask);
      void cleanupTask.catch((error) => {
        socketCloseFailures.push(new Error("Failed to clean up a closed realtime socket.", { cause: error }));
      }).finally(() => socketCloseTasks.delete(cleanupTask));
    });
  }

  server.on("upgrade", (request, socket, head) => {
    const upgradeTask = (async () => {
      if (isClosing || !documentEventsHealthy || !presenceEventsHealthy) {
        socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      let url;
      try { url = new URL(request.url ?? "/", "http://127.0.0.1"); }
      catch { socket.write("HTTP/1.1 400 Bad Request\r\n\r\n"); socket.destroy(); return; }
      if (url.pathname !== "/v1/realtime") {
        socket.write("HTTP/1.1 404 Not Found\r\n\r\n"); socket.destroy(); return;
      }
      // Browser WebSocket clients always send Origin. Native VS Code/self-hosted
      // clients may omit it; when present, require an exact configured origin.
      const origin = request.headers.origin;
      if (origin !== undefined && !allowedOriginSet.has(origin)) {
        socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      const token = readBearer(request);
      if (!token) {
        socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n"); socket.destroy(); return;
      }
      if (pendingUpgrades >= maxPendingUpgrades) {
        socket.write("HTTP/1.1 503 Service Unavailable\r\nRetry-After: 1\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      pendingUpgrades += 1;
      pendingUpgradeSockets.add(socket);
      try {
        const accessTokenHash = hashToken(token);
        const identity = await repository.getAccessIdentity(accessTokenHash);
        const session = identity ? await repository.getSession(identity.sessionId) : null;
        if (isClosing || socket.destroyed) return;
        if (!identity || !session || session.status !== "active" ||
            !session.participants.some((item) => item.id === identity.participantId)) {
          socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
          socket.destroy();
          return;
        }
        wss.handleUpgrade(request, socket, head, (client) => {
          const connectionTask = handleConnection(client, identity, session, accessTokenHash)
            .catch(() => client.close(1011, "Realtime connection initialization failed."));
          pendingConnectionTasks.add(connectionTask);
          void connectionTask.finally(() => pendingConnectionTasks.delete(connectionTask));
        });
      } catch {
        if (!socket.destroyed) {
          socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
          socket.destroy();
        }
      } finally {
        pendingUpgrades -= 1;
        pendingUpgradeSockets.delete(socket);
      }
    })();
    pendingUpgradeTasks.add(upgradeTask);
    void upgradeTask.catch(() => {
      // Never leave an unhandled upgrade-task rejection during shutdown.
      socket.destroy();
    }).finally(() => pendingUpgradeTasks.delete(upgradeTask));
  });

  let heartbeatRunning = false;
  let heartbeatTask = Promise.resolve();
  const heartbeat = setInterval(() => {
    if (heartbeatRunning || isClosing) return;
    heartbeatRunning = true;
    heartbeatTask = (async () => {
      // Bound database concurrency while avoiding a serial authorization
      // round-trip for every socket; slow queries must not starve later pings.
      const sockets = [...wss.clients];
      const authorizationBatchSize = 25;
      for (let offset = 0; offset < sockets.length; offset += authorizationBatchSize) {
        const batch = sockets.slice(offset, offset + authorizationBatchSize);
        await Promise.all(batch.map(async (socket) => {
          if (socket.readyState !== WebSocket.OPEN) return;
          if (socket.isAlive === false) { socket.terminate(); return; }
          const identity = await repository.getAccessIdentity(socket.accessTokenHash);
          const session = identity?.sessionId === socket.sessionId &&
            identity?.participantId === socket.participantId
            ? await repository.getSession(socket.sessionId) : null;
          const participant = session?.status === "active"
            ? session.participants.find((item) => item.id === socket.participantId)
            : null;
          if (!identity || !participant) {
            socket.close(1008, "Session access was revoked or participant is no longer active.");
            return;
          }
          socket.isAlive = false;
          socket.ping();
        }));
      }
    })().catch(() => {
      // If authorization cannot be revalidated, fail closed rather than
      // retaining a potentially revoked realtime capability.
      for (const socket of wss.clients) {
        if (socket.readyState === WebSocket.OPEN) {
          socket.close(1011, "Could not revalidate realtime authorization.");
        }
      }
    }).finally(() => { heartbeatRunning = false; });
    void heartbeatTask;
  }, authorizationHeartbeatIntervalMs);

  let presenceHeartbeatRunning = false;
  let presenceHeartbeatTask = Promise.resolve();
  let rateLimitPruneCounter = 0;
  const presenceHeartbeatIntervalMs = Math.min(
    HEARTBEAT_INTERVAL_MS,
    Math.max(1_000, Math.floor(presenceLeaseMs / 3))
  );
  const presenceHeartbeat = setInterval(() => {
    if (presenceHeartbeatRunning || isClosing) return;
    presenceHeartbeatRunning = true;
    presenceHeartbeatTask = (async () => {
      const socketsWithPresence = [...wss.clients].filter((socket) => socket.presenceConnectionId);
      const renewedConnections = new Set(await presenceRepository.heartbeat({
        gatewayId,
        connectionIds: socketsWithPresence.map((socket) => socket.presenceConnectionId),
        leaseMs: presenceLeaseMs
      }));
      for (const socket of socketsWithPresence) {
        if (!renewedConnections.has(socket.presenceConnectionId)) socket.terminate();
      }
      await presenceRepository.expireLeases();
      if (!isClosing) requestOutboxDispatch();
      rateLimitPruneCounter += 1;
      if (rateLimitPruneCounter % 4 === 0) {
        await presenceRepository.pruneRateLimitBuckets({ limit: 500 }).catch((error) => {
          // Avoid logging raw provider/database exceptions from maintenance work.
          process.stderr.write("Realtime rate-limit cleanup failed." + String.fromCharCode(10));
        });
      }
    })().catch(async () => {
      await closeRealtimeClientsForEventLoss();
    }).finally(() => { presenceHeartbeatRunning = false; });
    void presenceHeartbeatTask;
  }, presenceHeartbeatIntervalMs);

  let unsubscribeDocumentEvents;
  let unsubscribePresenceEvents;
  let unsubscribeTransportEvents;
  const transportSubscription = eventTransport
    ? (async () => {
      if (typeof eventTransport.captureCursor !== "function" ||
          typeof eventTransport.subscribe !== "function") {
        throw new TypeError("A durable event transport with captureCursor and subscribe is required.");
      }
      const cursor = await eventTransport.captureCursor();
      // Capture first, then reconcile durable leases, then subscribe from the
      // captured cursor so events committed during reconciliation are replayed.
      await presenceRepository.expireLeases();
      requestOutboxDispatch();
      unsubscribeTransportEvents = await eventTransport.subscribe({
        consumerId: gatewayId,
        cursor,
        onEvent: (event) => trackPersistenceTask((async () => {
          if (isClosing) return;
          if (event.type === "document.updated" ||
              event.type === "document.compacted" ||
              event.type === "document.snapshot.stored") {
            await handleCommittedDocumentEvent(event.payload);
          } else if (event.type === "presence.changed") {
            await handlePresenceEvent({ ...event.payload, type: event.type });
          }
        })()),
        onError: () => trackPersistenceTask((async () => {
          documentEventsHealthy = false;
          presenceEventsHealthy = false;
          // Do not let a later successful poll reopen the gateway until stale
          // sockets, document replicas, and presence leases have been evicted.
          await closeRealtimeClientsForEventLoss();
        })()),
        onReady: () => trackPersistenceTask((async () => {
          // The durable stream can recover while one or more recovery cleanups
          // are queued. Re-read the generation and cleanup barrier after each
          // await so an older readiness callback cannot reopen admission while
          // a newer event-loss or stream-gap cleanup is still in flight.
          while (!isClosing) {
            const generation = recoveryGeneration;
            const cleanup = gatewayCleanupPromise;
            await cleanup;
            if (isClosing) return;
            if (generation !== recoveryGeneration || cleanup !== gatewayCleanupPromise) continue;
            documentEventsHealthy = true;
            presenceEventsHealthy = true;
            return;
          }
        })()),
        onGap: ({ captureCursor }) => trackPersistenceTask((async () => {
          documentEventsHealthy = false;
          presenceEventsHealthy = false;
          // Take the new cursor before any reconciliation writes. Events
          // produced by lease cleanup must remain visible after recovery.
          const recoveredCursor = await captureCursor();
          await closeRealtimeClientsForEventLoss();
          await presenceRepository.expireLeases();
          requestOutboxDispatch();
          return recoveredCursor;
        })())
      });
      // Readiness is granted by onReady after a successful durable poll and
      // the gateway lease-cleanup barrier.
    })()
    : Promise.resolve();
  const documentSubscription = eventTransport
    ? Promise.resolve()
    : typeof documentRepository.subscribe === "function"
      ? documentRepository.subscribe(handleCommittedDocumentEvent, {
        onDisconnect: () => {
          documentEventsHealthy = false;
          return closeRealtimeClientsForEventLoss();
        },
        onReconnect: async () => {
          // PostgreSQL notifications emitted during the LISTEN outage were
          // lost. Do not reopen document admission until gateway cleanup and
          // authoritative lease reconciliation have completed.
          await removeGatewayPresence();
          requestOutboxDispatch();
          await presenceRepository.expireLeases();
          if (!isClosing) documentEventsHealthy = true;
        }
      }).then((unsubscribe) => {
        unsubscribeDocumentEvents = unsubscribe;
        if (!isClosing) documentEventsHealthy = true;
      })
      : Promise.resolve();
  const presenceSubscription = eventTransport
    ? Promise.resolve()
    : typeof presenceRepository.subscribe === "function"
      ? presenceRepository.subscribe(handlePresenceEvent, {
        onDisconnect: () => {
          presenceEventsHealthy = false;
          return closeRealtimeClientsForEventLoss();
        },
        onReconnect: async () => {
          // Notifications emitted during the LISTEN outage were lost. Finish
          // the disconnect cleanup before reconciling leases and reopening
          // upgrades; retry gateway removal here if the prior cleanup failed.
          await removeGatewayPresence();
          requestOutboxDispatch();
          await presenceRepository.expireLeases();
          if (!isClosing) presenceEventsHealthy = true;
        }
      }).then((unsubscribe) => {
        unsubscribePresenceEvents = unsubscribe;
        if (!isClosing) presenceEventsHealthy = true;
      })
      : Promise.resolve();

  const ready = Promise.allSettled([
    transportSubscription, documentSubscription, presenceSubscription
  ]).then(async (results) => {
    const failure = results.find((result) => result.status === "rejected");
    if (failure) {
      documentEventsHealthy = false;
      presenceEventsHealthy = false;
      await Promise.allSettled([
        unsubscribeTransportEvents?.(),
        unsubscribeDocumentEvents?.(),
        unsubscribePresenceEvents?.()
      ]);
      throw failure.reason;
    }
    try {
      if (!eventTransport) {
        await presenceRepository.expireLeases();
        requestOutboxDispatch();
      }
    } catch (error) {
      documentEventsHealthy = false;
      presenceEventsHealthy = false;
      await Promise.allSettled([
        unsubscribeTransportEvents?.(),
        unsubscribeDocumentEvents?.(),
        unsubscribePresenceEvents?.()
      ]);
      throw error;
    }
  });

  return {
    ready,
    close() {
      if (closePromise) return closePromise;
      isClosing = true;
      documentEventsHealthy = false;
      presenceEventsHealthy = false;
      closePromise = (async () => {
        await ready.catch(() => {});
        await outboxDispatchQueue;
        documentEventsHealthy = false;
        presenceEventsHealthy = false;
        clearInterval(heartbeat);
        clearInterval(presenceHeartbeat);
        // Join maintenance already in flight before draining dispatch work or
        // removing this gateway's leases. A heartbeat can touch PostgreSQL and
        // enqueue outbox work, so closing only the interval is not sufficient.
        await Promise.allSettled([heartbeatTask, presenceHeartbeatTask]);
        for (const socket of pendingUpgradeSockets) socket.destroy();
        pendingUpgradeSockets.clear();
        // WebSocket upgrades are detached from the HTTP server's ordinary
        // connection accounting. Wait for their authorization lookups and
        // post-upgrade registration paths explicitly.
        const connectedSockets = [...wss.clients];
        const socketCloseEvents = connectedSockets.map((socket) => {
          if (socket.readyState === WebSocket.CLOSED) return Promise.resolve();
          return new Promise((resolve) => socket.once("close", resolve));
        });
        for (const socket of connectedSockets) socket.terminate();
        await Promise.all(socketCloseEvents);
        // EventEmitter does not await async close listeners. Join every
        // connection, upgrade and socket-cleanup task before touching the
        // gateway lease or allowing the runtime to close the PostgreSQL pool.
        while (pendingUpgradeTasks.size || pendingConnectionTasks.size || socketCloseTasks.size) {
          const pendingTasks = [
            ...pendingUpgradeTasks,
            ...pendingConnectionTasks,
            ...socketCloseTasks
          ];
          if (pendingTasks.length === 0) {
            await Promise.resolve();
            continue;
          }
          await Promise.allSettled(pendingTasks);
        }
        const shutdownFailures = [...socketCloseFailures];
        const attemptShutdownStep = async (name, action) => {
          try {
            await action();
          } catch (error) {
            shutdownFailures.push(new Error(`Failed to close realtime ${name}.`, { cause: error }));
          }
        };
        // Shutdown must join the same serialized lifecycle queue as presence
        // registration and event-loss cleanup. Otherwise removeGateway can
        // finish before an already-started joinPresence commits, leaving a
        // lease behind after this gateway has closed.
        await attemptShutdownStep("presence leases", async () => {
          const cleanup = gatewayCleanupPromise.then(() =>
            presenceRepository.removeGateway({ gatewayId })
          );
          gatewayCleanupPromise = cleanup.then(() => undefined, () => undefined);
          await cleanup;
          requestOutboxDispatch();
        });
        await attemptShutdownStep("event transport subscription", () => unsubscribeTransportEvents?.());
        await outboxDispatchQueue;
        await attemptShutdownStep("document subscription", () => unsubscribeDocumentEvents?.());
        await attemptShutdownStep("presence subscription", () => unsubscribePresenceEvents?.());
        // Notification callbacks can enqueue outbox dispatch after the first
        // drain above. Join the queue again after both subscriptions have
        // detached and drained their admitted callbacks.
        await outboxDispatchQueue;
        // Some transports detach future callbacks without joining callbacks
        // already admitted. Drain those callbacks while the transport is still
        // open: event-loss and gap handlers may enqueue a final durable outbox
        // dispatch as part of their gateway-presence cleanup.
        await drainPersistenceTasks();
        await attemptShutdownStep("gateway presence cleanup", () => gatewayCleanupPromise);
        await outboxDispatchQueue;
        if (eventTransport) {
          await attemptShutdownStep("event transport", () => eventTransport.close());
        }
        // Closing a transport may itself settle provider-owned work. Join the
        // gateway task and dispatch queues once more before destroying replicas.
        await drainPersistenceTasks();
        await outboxDispatchQueue;
        for (const entry of documents.values()) entry.shared.destroy();
        documents.clear();
        documentLoads.clear();
        knownPresenceBySession.clear();
        presenceSyncQueues.clear();
        rooms.clear();
        await attemptShutdownStep("WebSocket server", () => new Promise((resolve, reject) => {
          wss.close((error) => error ? reject(error) : resolve());
        }));
        if (shutdownFailures.length === 1) throw shutdownFailures[0];
        if (shutdownFailures.length > 1) {
          throw new AggregateError(shutdownFailures, "One or more realtime resources failed to close.");
        }
      })();
      return closePromise;
    }
  };
}
