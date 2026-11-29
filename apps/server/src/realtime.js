import { createHash, randomUUID } from "node:crypto";
import { WebSocketServer, WebSocket } from "ws";
import { createEnvelope } from "../../../packages/protocol/src/index.js";

const MAX_MESSAGE_BYTES = 8 * 1024;
const HEARTBEAT_INTERVAL_MS = 30_000;

const hashToken = (token) => createHash("sha256").update(token).digest("hex");

function readBearer(request) {
  const match = /^Bearer ([A-Za-z0-9_-]{40,100})$/.exec(request.headers.authorization ?? "");
  return match?.[1] ?? null;
}

function safeSend(socket, value) {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(value));
}

export function attachRealtime(server, { repository }) {
  if (!repository || typeof repository.getAccessIdentity !== "function") {
    throw new TypeError("A session repository with getAccessIdentity is required.");
  }

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_MESSAGE_BYTES,
    perMessageDeflate: false,
    clientTracking: true
  });
  const rooms = new Map();
  const participantConnections = new Map();

  function broadcast(sessionId, envelope, except) {
    for (const peer of rooms.get(sessionId) ?? []) {
      if (peer !== except) safeSend(peer, envelope);
    }
  }

  function addPresence(sessionId, participantId, displayName) {
    let participants = participantConnections.get(sessionId);
    if (!participants) {
      participants = new Map();
      participantConnections.set(sessionId, participants);
    }
    const current = participants.get(participantId);
    participants.set(participantId, {
      displayName,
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

  async function handleConnection(socket, request, identity, session) {
    const sessionId = identity.sessionId;
    const participant = session.participants.find((item) => item.id === identity.participantId);
    if (!participant || session.status !== "active") {
      socket.close(1008, "Session participant is no longer active.");
      return;
    }

    let room = rooms.get(sessionId);
    if (!room) {
      room = new Set();
      rooms.set(sessionId, room);
    }
    room.add(socket);
    socket.isAlive = true;
    socket.sessionId = sessionId;
    socket.participantId = identity.participantId;

    const firstConnection = addPresence(sessionId, participant.id, participant.displayName);
    const online = [...(participantConnections.get(sessionId) ?? new Map())].map(([id, item]) => ({
      participantId: id,
      displayName: item.displayName,
      role: item.role,
      state: "active"
    }));

    safeSend(socket, {
      type: "session.snapshot",
      protocolVersion: 1,
      sessionId,
      participantId: participant.id,
      participants: online
    });

    if (firstConnection) {
      broadcast(sessionId, createEnvelope({
        type: "session.join",
        sessionId,
        senderId: participant.id,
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
      try {
        message = JSON.parse(data.toString());
      } catch {
        socket.close(1007, "Invalid JSON message.");
        return;
      }

      if (!message || typeof message !== "object" || Array.isArray(message) ||
          message.type !== "presence.update" || message.protocolVersion !== 1 ||
          message.sessionId !== sessionId || !message.payload ||
          !["active", "idle", "focused"].includes(message.payload.state)) {
        socket.close(1008, "Unsupported or invalid realtime message.");
        return;
      }

      const envelope = createEnvelope({
        type: "presence.update",
        sessionId,
        senderId: participant.id,
        payload: { state: message.payload.state }
      });
      broadcast(sessionId, envelope, socket);
    });

    socket.on("close", () => {
      const currentRoom = rooms.get(sessionId);
      currentRoom?.delete(socket);
      if (currentRoom?.size === 0) rooms.delete(sessionId);
      const wentOffline = removePresence(sessionId, participant.id);
      if (wentOffline) {
        broadcast(sessionId, createEnvelope({
          type: "session.leave",
          sessionId,
          senderId: participant.id,
          payload: { reason: "disconnected" }
        }));
      }
    });
  }

  server.on("upgrade", async (request, socket, head) => {
    let url;
    try {
      url = new URL(request.url ?? "/", "http://127.0.0.1");
    } catch {
      socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      socket.destroy();
      return;
    }

    if (url.pathname !== "/v1/realtime") {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }

    const token = readBearer(request);
    if (!token) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    try {
      const identity = await repository.getAccessIdentity(hashToken(token));
      const session = identity ? await repository.getSession(identity.sessionId) : null;
      if (!identity || !session || session.status !== "active" ||
          !session.participants.some((item) => item.id === identity.participantId)) {
        socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }

      wss.handleUpgrade(request, socket, head, (client) => {
        void handleConnection(client, request, identity, session);
      });
    } catch {
      socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
      socket.destroy();
    }
  });

  const heartbeat = setInterval(() => {
    for (const socket of wss.clients) {
      if (socket.isAlive === false) {
        socket.terminate();
        continue;
      }
      socket.isAlive = false;
      socket.ping();
    }
  }, HEARTBEAT_INTERVAL_MS);

  return {
    close() {
      clearInterval(heartbeat);
      for (const socket of wss.clients) socket.close(1001, "Server shutting down.");
      wss.close();
    }
  };
}
