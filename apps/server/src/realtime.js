import { createHash, randomUUID } from "node:crypto";
import { WebSocketServer, WebSocket } from "ws";
import { createEnvelope, validateEnvelope } from "../../../packages/protocol/src/index.js";
import { DocumentTransferAssembler, MAX_CHUNK_BYTES } from "../../../packages/protocol/src/document-transfer.js";
import { createSharedDocument } from "../../../packages/documents/src/index.js";
import { InMemoryDocumentRepository } from "../../../packages/persistence/src/index.js";

const MAX_MESSAGE_BYTES = 96 * 1024;
const MAX_BUFFERED_BYTES = 1024 * 1024;
const MAX_DOCUMENTS_PER_SESSION = 64;
const SNAPSHOT_COMPACT_UPDATE_THRESHOLD = 500;
const SNAPSHOT_COMPACT_BYTES_THRESHOLD = 1024 * 1024;
const HEARTBEAT_INTERVAL_MS = 30_000;
const hashToken = (token) => createHash("sha256").update(token).digest("hex");

const readBearer = (request) => {
  const match = /^Bearer ([A-Za-z0-9_-]{40,100})$/.exec(request.headers.authorization ?? "");
  return match?.[1] ?? null;
};

function safeSend(socket, value) {
  if (socket.readyState !== WebSocket.OPEN) return false;
  if (socket.bufferedAmount > MAX_BUFFERED_BYTES) {
    socket.close(1013, "Client cannot keep up with document updates.");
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

  function broadcastDocument(entry, envelope, except) {
    for (const peer of entry.subscribers) {
      if (peer !== except) safeSend(peer, envelope);
    }
  }

  async function sendChunkedFrame(socket, envelope) {
    if (socket.readyState !== WebSocket.OPEN) return false;
    const sent = new Promise((resolve, reject) => {
      socket.send(JSON.stringify(envelope), (error) => error ? reject(error) : resolve());
    });
    await sent;
    if (socket.bufferedAmount <= MAX_BUFFERED_BYTES) return socket.readyState === WebSocket.OPEN;
    const transport = socket._socket;
    if (!transport || socket.readyState !== WebSocket.OPEN) return false;
    const drained = await new Promise((resolve) => {
      const timer = setTimeout(() => finish(false), 5_000);
      const finish = (ok) => {
        clearTimeout(timer);
        transport.off("drain", onDrain);
        resolve(ok);
      };
      const onDrain = () => finish(true);
      transport.once("drain", onDrain);
    });
    if (!drained && socket.readyState === WebSocket.OPEN) socket.close(1013, "Client cannot keep up with document updates.");
    return drained && socket.readyState === WebSocket.OPEN;
  }

  async function sendChunkedUpdate(socket, sessionId, senderId, documentId, update) {
    if (socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > MAX_BUFFERED_BYTES) {
      if (socket.readyState === WebSocket.OPEN) socket.close(1013, "Client cannot keep up with document updates.");
      return false;
    }
    const transferId = randomUUID();
    const chunkSize = MAX_CHUNK_BYTES;
    const sha256 = createHash("sha256").update(update).digest("hex");
    const totalChunks = Math.ceil(update.byteLength / chunkSize);
    if (!await sendChunkedFrame(socket, createEnvelope({
      type: "document.transfer.start", sessionId, senderId,
      payload: { documentId, transferId, totalBytes: update.byteLength, chunkSize, sha256 }
    }))) return false;
    for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex += 1) {
      const chunk = update.subarray(chunkIndex * chunkSize, Math.min(update.byteLength, (chunkIndex + 1) * chunkSize));
      if (!await sendChunkedFrame(socket, createEnvelope({
        type: "document.transfer.chunk", sessionId, senderId,
        payload: { documentId, transferId, chunkIndex, dataBase64: encode(chunk) }
      }))) return false;
    }
    return sendChunkedFrame(socket, createEnvelope({
      type: "document.transfer.complete", sessionId, senderId,
      payload: { documentId, transferId }
    }));
  }

  function broadcastChunkedUpdate(entry, sessionId, senderId, documentId, update, except) {
    for (const peer of entry.subscribers) {
      if (peer !== except) {
        void sendChunkedUpdate(peer, sessionId, senderId, documentId, update)
          .catch(() => peer.close(1013, "Document transfer could not be delivered."));
      }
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
    socket.transferAssembler?.close();
    for (const documentId of socket.documentIds ?? []) {
      const entry = documents.get(documentKey(socket.sessionId, documentId));
      if (!entry) continue;
      entry.subscribers.delete(socket);
    }
    socket.documentIds?.clear();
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
      if (state.byteLength > 64 * 1024 || vector.byteLength > 64 * 1024) {
        entry.subscribers.delete(socket);
        socket.documentIds.delete(documentId);
        sendProtocolError(socket, socket.sessionId, "DOCUMENT_TOO_LARGE", "Document state exceeds the transport limit.");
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
      const update = socket.transferAssembler.complete(payload);
      const updateId = createHash("sha256")
        .update(`${participant.id}:${payload.transferId}`)
        .digest("hex");
      await enqueueDocumentWrite(entry, async () => {
        const candidate = createSharedDocument({ guid: documentKey(socket.sessionId, documentId) });
        try {
          candidate.applyUpdate(entry.shared.encodeState());
          candidate.applyTransferUpdate(update);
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
        entry.shared.applyTransferUpdate(update, socket);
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
        broadcastChunkedUpdate(entry, socket.sessionId, participant.id, documentId, update, socket);
      });
      return;
    }

    if (type === "document.sync.request") {
      await entry.writeQueue;
      const update = entry.shared.encodeUpdateSince(decode(payload.stateVectorBase64));
      const vector = entry.shared.encodeStateVector();
      if (update.byteLength > 64 * 1024 || vector.byteLength > 64 * 1024) {
        sendProtocolError(socket, socket.sessionId, "DOCUMENT_TOO_LARGE", "Document state exceeds the transport limit.");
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
      socket.transferAssembler.abortDocument(documentId);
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
