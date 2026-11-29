import { createHash } from "node:crypto";
import { WebSocketServer, WebSocket } from "ws";
import { createEnvelope, validateEnvelope } from "../../../packages/protocol/src/index.js";
import { createSharedDocument } from "../../../packages/documents/src/index.js";
import { DocumentTransferAssembler } from "../../../packages/protocol/src/document-transfer.js";
import { InMemoryDocumentRepository } from "../../../packages/persistence/src/index.js";

const MAX_MESSAGE_BYTES = 96 * 1024;
const MAX_DOCUMENTS_PER_SESSION = 64;
const SNAPSHOT_COMPACT_UPDATE_THRESHOLD = 500;
const SNAPSHOT_COMPACT_BYTES_THRESHOLD = 1024 * 1024;
const HEARTBEAT_INTERVAL_MS = 30_000;
const MAX_SOCKET_BUFFERED_BYTES = 1024 * 1024;
const SOCKET_BACKPRESSURE_LOW_WATER_BYTES = 256 * 1024;
const SOCKET_BACKPRESSURE_TIMEOUT_MS = 30_000;
const TRANSFER_CHUNK_BYTES = 48 * 1024;
const hashToken = (token) => createHash("sha256").update(token).digest("hex");

const readBearer = (request) => {
  const match = /^Bearer ([A-Za-z0-9_-]{40,100})$/.exec(request.headers.authorization ?? "");
  return match?.[1] ?? null;
};

function safeSend(socket, value) {
  if (socket.readyState !== WebSocket.OPEN) return false;
  if (socket.bufferedAmount > MAX_SOCKET_BUFFERED_BYTES) {
    socket.close(1013, "Realtime client is too slow.");
    return false;
  }
  socket.send(JSON.stringify(value));
  return true;
}

function encode(bytes) {
  return Buffer.from(bytes).toString("base64");
}

function decode(value) {
  return new Uint8Array(Buffer.from(value, "base64"));
}

export function attachRealtime(server, {
  repository,
  documentRepository = new InMemoryDocumentRepository()
}) {
  if (!repository || typeof repository.getAccessIdentity !== "function") {
    throw new TypeError("A session repository with getAccessIdentity is required.");
  }
  for (const method of ["ensureDocument", "getDocumentSnapshot", "appendUpdate", "getUpdates", "compactDocument"]) {
    if (typeof documentRepository?.[method] !== "function") {
      throw new TypeError(`A document repository with ${method} is required.`);
    }
  }

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_MESSAGE_BYTES,
    perMessageDeflate: false,
    clientTracking: true
  });
  const rooms = new Map();
  const participantConnections = new Map();
  const documents = new Map();
  const documentLoads = new Map();
  let isClosing = false;

  const documentKey = (sessionId, documentId) => JSON.stringify([sessionId, documentId]);

  async function waitForSocketCapacity(socket) {
    const deadline = Date.now() + SOCKET_BACKPRESSURE_TIMEOUT_MS;
    while (socket.readyState === WebSocket.OPEN &&
           socket.bufferedAmount > SOCKET_BACKPRESSURE_LOW_WATER_BYTES) {
      if (Date.now() >= deadline) {
        socket.close(1013, "Realtime outbound transfer timed out under backpressure.");
        return false;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return socket.readyState === WebSocket.OPEN;
  }

  async function sendDocumentTransfer(socket, sessionId, senderId, documentId, bytes) {
    if (!(bytes instanceof Uint8Array) || bytes.byteLength < 1 ||
        bytes.byteLength > 16 * 1024 * 1024) {
      throw new RangeError("Document transfer payload must be between 1 byte and 16 MiB.");
    }
    const transferId = globalThis.crypto.randomUUID();
    const digest = createHash("sha256").update(bytes).digest("hex");
    const totalChunks = Math.ceil(bytes.byteLength / TRANSFER_CHUNK_BYTES);
    const send = async (type, payload) => {
      if (!await waitForSocketCapacity(socket)) return false;
      return safeSend(socket, createEnvelope({ type, sessionId, senderId, payload }));
    };

    if (!await send("document.transfer.start", {
      documentId, transferId, totalBytes: bytes.byteLength,
      chunkSize: TRANSFER_CHUNK_BYTES, sha256: digest
    })) return false;

    for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex += 1) {
      const offset = chunkIndex * TRANSFER_CHUNK_BYTES;
      const chunk = bytes.subarray(offset, Math.min(offset + TRANSFER_CHUNK_BYTES, bytes.byteLength));
      if (!await send("document.transfer.chunk", {
        documentId, transferId, chunkIndex, dataBase64: encode(chunk)
      })) return false;
      // Yield between frames so the WebSocket implementation can flush the
      // current chunk before the producer queues the next one.
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    return send("document.transfer.complete", { documentId, transferId });
  }

  function broadcastDocument(entry, envelope, except) {
    for (const peer of entry.subscribers) {
      if (peer !== except) safeSend(peer, envelope);
    }
  }

  function broadcast(sessionId, envelope, except) {
    for (const peer of rooms.get(sessionId) ?? []) {
      if (peer !== except) safeSend(peer, envelope);
    }
  }

  function addPresence(sessionId, participant) {
    let participants = participantConnections.get(sessionId);
    if (!participants) participantConnections.set(sessionId, participants = new Map());
    const current = participants.get(participant.id);
    participants.set(participant.id, {
      displayName: participant.displayName,
      role: participant.role,
      connections: (current?.connections ?? 0) + 1
    });
    return !current;
  }

  function removePresence(sessionId, participantId) {
    const participants = participantConnections.get(sessionId);
    const current = participants?.get(participantId);
    if (!current) return false;
    if (current.connections > 1) {
      participants.set(participantId, { ...current, connections: current.connections - 1 });
      return false;
    }
    participants.delete(participantId);
    if (participants.size === 0) participantConnections.delete(sessionId);
    return true;
  }

  async function getDocument(sessionId, documentId, create = false) {
    const key = documentKey(sessionId, documentId);
    const cached = documents.get(key);
    if (cached) return cached;
    if (!create) return null;

    let loading = documentLoads.get(key);
    if (!loading) {
      const sessionPrefix = `[${JSON.stringify(sessionId)},`;
      const loadedDocumentCount = [...documents.keys(), ...documentLoads.keys()]
        .filter((item) => item.startsWith(sessionPrefix)).length;
      if (loadedDocumentCount >= MAX_DOCUMENTS_PER_SESSION) {
        throw new RangeError("Session document limit reached.");
      }
      loading = (async () => {
        const shared = createSharedDocument({ guid: key });
        try {
          await documentRepository.ensureDocument({ sessionId, documentId });
          const snapshot = await documentRepository.getDocumentSnapshot({ sessionId, documentId });
          if (snapshot?.snapshot) shared.applySnapshot(snapshot.snapshot);
          const updates = await documentRepository.getUpdates({ sessionId, documentId });
          for (const record of updates) shared.applyUpdate(record.update);
          if (isClosing) throw new Error("Realtime gateway is shutting down.");

          const latestSequence = updates.at(-1)?.sequence ?? snapshot?.sequence ?? 0;
          const replayBytes = updates.reduce((total, record) => total + record.update.byteLength, 0);
          if (updates.length >= SNAPSHOT_COMPACT_UPDATE_THRESHOLD ||
              replayBytes >= SNAPSHOT_COMPACT_BYTES_THRESHOLD) {
            await documentRepository.compactDocument({
              sessionId,
              documentId,
              snapshot: shared.encodeState(),
              throughSequence: latestSequence
            });
          }

          const entry = {
            shared,
            subscribers: new Set(),
            writeQueue: Promise.resolve(),
            updatesSinceSnapshot: updates.length >= SNAPSHOT_COMPACT_UPDATE_THRESHOLD ||
              replayBytes >= SNAPSHOT_COMPACT_BYTES_THRESHOLD ? 0 : updates.length,
            bytesSinceSnapshot: updates.length >= SNAPSHOT_COMPACT_UPDATE_THRESHOLD ||
              replayBytes >= SNAPSHOT_COMPACT_BYTES_THRESHOLD ? 0 : replayBytes,
            lastSequence: latestSequence
          };
          documents.set(key, entry);
          return entry;
        } catch (error) {
          shared.destroy();
          throw error;
        }
      })().finally(() => documentLoads.delete(key));
      documentLoads.set(key, loading);
    }
    return loading;
  }

  function closeSocketDocuments(socket) {
    for (const documentId of socket.documentIds ?? []) {
      const entry = documents.get(documentKey(socket.sessionId, documentId));
      if (!entry) continue;
      entry.subscribers.delete(socket);
    }
    socket.documentIds?.clear();
    socket.transferAssembler?.close();
  }

  function enqueueDocumentWrite(entry, operation) {
    const result = entry.writeQueue.then(operation);
    entry.writeQueue = result.catch(() => {});
    return result;
  }

  function sendProtocolError(socket, sessionId, code, message) {
    safeSend(socket, createEnvelope({
      type: "protocol.error",
      sessionId,
      senderId: "server",
      payload: { code, message }
    }));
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
      entry.subscribers.add(socket);
      socket.documentIds.add(documentId);
      const state = entry.shared.encodeState();
      const vector = entry.shared.encodeStateVector();
      if (vector.byteLength > 64 * 1024) {
        entry.subscribers.delete(socket);
        socket.documentIds.delete(documentId);
        sendProtocolError(socket, socket.sessionId, "DOCUMENT_TOO_LARGE", "Document state vector exceeds the transport limit.");
        return;
      }
      if (state.byteLength > 64 * 1024) {
        try {
          await sendDocumentTransfer(socket, socket.sessionId, "server", documentId, state);
        } catch {
          sendProtocolError(socket, socket.sessionId, "DOCUMENT_TRANSFER_FAILED", "Document snapshot transfer could not be sent.");
        }
        return;
      }
      safeSend(socket, createEnvelope({
        type: "document.sync.response",
        sessionId: socket.sessionId,
        senderId: "server",
        payload: { documentId, stateVectorBase64: encode(vector), updateBase64: encode(state) }
      }));
      return;
    }

    const entry = documents.get(documentKey(socket.sessionId, documentId));
    if (!entry || !socket.documentIds.has(documentId) || !entry.subscribers.has(socket)) {
      sendProtocolError(socket, socket.sessionId, "DOCUMENT_NOT_OPEN", "Open the document before sending document messages.");
      return;
    }

    if (type === "document.transfer.start") {
      if (participant.role === "viewer") {
        sendProtocolError(socket, socket.sessionId, "READ_ONLY", "Viewer participants cannot modify documents.");
        return;
      }
      socket.transferAssembler.start(payload);
      return;
    }

    if (type === "document.transfer.chunk") {
      if (participant.role === "viewer") {
        sendProtocolError(socket, socket.sessionId, "READ_ONLY", "Viewer participants cannot modify documents.");
        return;
      }
      socket.transferAssembler.addChunk(payload);
      return;
    }

    if (type === "document.transfer.abort") {
      socket.transferAssembler.abort(payload);
      return;
    }

    if (type === "document.transfer.complete") {
      if (participant.role === "viewer") {
        sendProtocolError(socket, socket.sessionId, "READ_ONLY", "Viewer participants cannot modify documents.");
        return;
      }
      const snapshot = socket.transferAssembler.complete(payload);
      await enqueueDocumentWrite(entry, async () => {
        // Merge the incoming Yjs snapshot with the current replica before replacing
        // the durable snapshot. This preserves concurrent CRDT changes.
        const candidate = createSharedDocument({ guid: documentKey(socket.sessionId, documentId) });
        try {
          candidate.applySnapshot(entry.shared.encodeState());
          candidate.applySnapshot(snapshot);
          const mergedSnapshot = candidate.encodeState();
          await documentRepository.compactDocument({
            sessionId: socket.sessionId,
            documentId,
            snapshot: mergedSnapshot,
            throughSequence: entry.lastSequence
          });
          entry.shared.applySnapshot(snapshot);
          entry.updatesSinceSnapshot = 0;
          entry.bytesSinceSnapshot = 0;

          // Large inbound updates must reach existing subscribers as actual
          // Yjs updates, not as a synthetic awareness event.
          for (const peer of entry.subscribers) {
            if (peer === socket) continue;
            void sendDocumentTransfer(peer, socket.sessionId, participant.id, documentId, snapshot)
              .catch(() => {
                if (peer.readyState === WebSocket.OPEN) {
                  peer.close(1011, "Could not deliver a document transfer.");
                }
              });
          }
        } finally {
          candidate.destroy();
        }
      });
      return;
    }

    if (type === "document.sync.request") {
      await entry.writeQueue;
      const update = entry.shared.encodeUpdateSince(decode(payload.stateVectorBase64));
      const vector = entry.shared.encodeStateVector();
      if (vector.byteLength > 64 * 1024) {
        sendProtocolError(socket, socket.sessionId, "DOCUMENT_TOO_LARGE", "Document state vector exceeds the transport limit.");
        return;
      }
      if (update.byteLength > 64 * 1024) {
        try {
          await sendDocumentTransfer(socket, socket.sessionId, "server", documentId, update);
        } catch {
          sendProtocolError(socket, socket.sessionId, "DOCUMENT_TRANSFER_FAILED", "Incremental document transfer could not be sent.");
        }
        return;
      }
      safeSend(socket, createEnvelope({
        type: "document.sync.response",
        sessionId: socket.sessionId,
        senderId: "server",
        payload: { documentId, stateVectorBase64: encode(vector), updateBase64: encode(update) }
      }));
      return;
    }

    if (type === "document.update") {
      if (participant.role === "viewer") {
        sendProtocolError(socket, socket.sessionId, "READ_ONLY", "Viewer participants cannot modify documents.");
        return;
      }
      const update = decode(payload.updateBase64);
      const updateId = createHash("sha256")
        .update(`${participant.id}:${message.messageId}`)
        .digest("hex");

      await enqueueDocumentWrite(entry, async () => {
        // Validate against a temporary copy before committing bytes to durable storage.
        const candidate = createSharedDocument({ guid: documentKey(socket.sessionId, documentId) });
        try {
          candidate.applyUpdate(entry.shared.encodeState());
          candidate.applyUpdate(update);
        } finally {
          candidate.destroy();
        }

        const stored = await documentRepository.appendUpdate({
          sessionId: socket.sessionId,
          documentId,
          updateId,
          update,
          expectedSequence: entry.lastSequence
        });
        entry.shared.applyUpdate(update, socket);
        if (stored.stored) {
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

        broadcastDocument(entry, createEnvelope({
          type: "document.update",
          sessionId: socket.sessionId,
          senderId: participant.id,
          payload
        }), socket);
      });
      return;
    }

    if (type === "document.awareness") {
      broadcastDocument(entry, createEnvelope({
        type: "document.awareness",
        sessionId: socket.sessionId,
        senderId: participant.id,
        payload
      }), socket);
      return;
    }

    if (type === "document.close") {
      entry.subscribers.delete(socket);
      socket.documentIds.delete(documentId);
    }
  }
  function handleConnection(socket, identity, session) {
    const participant = session.participants.find((item) => item.id === identity.participantId);
    if (!participant || session.status !== "active") {
      socket.close(1008, "Session participant is no longer active.");
      return;
    }

    let room = rooms.get(identity.sessionId);
    if (!room) rooms.set(identity.sessionId, room = new Set());
    room.add(socket);
    socket.isAlive = true;
    socket.sessionId = identity.sessionId;
    socket.participantId = participant.id;
    socket.documentIds = new Set();
    socket.transferAssembler = new DocumentTransferAssembler();

    const firstConnection = addPresence(identity.sessionId, participant);
    const online = [...(participantConnections.get(identity.sessionId) ?? new Map())].map(([id, item]) => ({
      participantId: id, displayName: item.displayName, role: item.role, state: "active"
    }));
    safeSend(socket, {
      type: "session.snapshot", protocolVersion: 1,
      sessionId: identity.sessionId, participantId: participant.id, participants: online
    });

    if (firstConnection) {
      broadcast(identity.sessionId, createEnvelope({
        type: "session.join", sessionId: identity.sessionId, senderId: participant.id,
        payload: { participantId: participant.id, displayName: participant.displayName }
      }), socket);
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

      try {
        if (message.type === "presence.update") {
          broadcast(identity.sessionId, createEnvelope({
            type: "presence.update", sessionId: identity.sessionId, senderId: participant.id,
            payload: message.payload
          }), socket);
          return;
        }
        if (message.type.startsWith("document.")) {
          if (message.type === "document.sync.response") {
            socket.close(1008, "Clients cannot send server synchronization responses.");
            return;
          }
          void handleDocumentMessage(socket, message, participant).catch((error) => {
            sendProtocolError(socket, identity.sessionId, "DOCUMENT_OPERATION_FAILED",
              error instanceof RangeError ? error.message : "Document operation rejected.");
          });
          return;
        }
        socket.close(1008, "Message type is not accepted from clients.");
      } catch (error) {
        sendProtocolError(socket, identity.sessionId, "DOCUMENT_OPERATION_FAILED",
          error instanceof RangeError ? error.message : "Document operation rejected.");
      }
    });

    socket.on("close", () => {
      closeSocketDocuments(socket);
      const currentRoom = rooms.get(identity.sessionId);
      currentRoom?.delete(socket);
      if (currentRoom?.size === 0) rooms.delete(identity.sessionId);
      if (removePresence(identity.sessionId, participant.id)) {
        broadcast(identity.sessionId, createEnvelope({
          type: "session.leave", sessionId: identity.sessionId,
          senderId: participant.id, payload: { reason: "disconnected" }
        }));
      }
    });
  }

  server.on("upgrade", async (request, socket, head) => {
    let url;
    try { url = new URL(request.url ?? "/", "http://127.0.0.1"); }
    catch { socket.write("HTTP/1.1 400 Bad Request\r\n\r\n"); socket.destroy(); return; }
    if (url.pathname !== "/v1/realtime") {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n"); socket.destroy(); return;
    }
    const token = readBearer(request);
    if (!token) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n"); socket.destroy(); return;
    }
    try {
      const identity = await repository.getAccessIdentity(hashToken(token));
      const session = identity ? await repository.getSession(identity.sessionId) : null;
      if (!identity || !session || session.status !== "active" ||
          !session.participants.some((item) => item.id === identity.participantId)) {
        socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n"); socket.destroy(); return;
      }
      wss.handleUpgrade(request, socket, head, (client) => handleConnection(client, identity, session));
    } catch {
      socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n"); socket.destroy();
    }
  });

  const heartbeat = setInterval(() => {
    for (const socket of wss.clients) {
      if (socket.isAlive === false) { socket.terminate(); continue; }
      socket.isAlive = false;
      socket.ping();
    }
  }, HEARTBEAT_INTERVAL_MS);

  return {
    close() {
      isClosing = true;
      clearInterval(heartbeat);
      for (const entry of documents.values()) entry.shared.destroy();
      documents.clear();
      for (const socket of wss.clients) socket.terminate();
      wss.close();
    }
  };
}
