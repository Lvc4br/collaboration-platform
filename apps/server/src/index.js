import { createServer } from "node:http";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  createSession, joinSession, leaveSession, changeParticipantRole
} from "../../../packages/sessions/src/index.js";

const BODY_LIMIT = 8 * 1024;
const tokenHash = (token) => createHash("sha256").update(token).digest("hex");
const newToken = () => randomBytes(32).toString("base64url");

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function send(response, status, data) {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff"
  });
  response.end(JSON.stringify(data));
}

async function readJson(request) {
  const contentType = request.headers["content-type"] ?? "";
  if (!contentType.toLowerCase().startsWith("application/json")) {
    throw new HttpError(415, "Content-Type must be application/json.");
  }

  let body = "";
  for await (const chunk of request) {
    body += chunk;
    if (Buffer.byteLength(body) > BODY_LIMIT) {
      throw new HttpError(413, "Request body exceeds the 8 KiB limit.");
    }
  }

  try {
    const value = JSON.parse(body);
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("Expected a JSON object.");
    }
    return value;
  } catch {
    throw new HttpError(400, "Request body must be a valid JSON object.");
  }
}

function bearerToken(request) {
  const header = request.headers.authorization ?? "";
  const match = /^Bearer ([A-Za-z0-9_-]{40,100})$/.exec(header);
  if (!match) throw new HttpError(401, "A valid bearer token is required.");
  return match[1];
}

export function createCollaborationServer() {
  const sessions = new Map();
  const accessTokens = new Map();
  const inviteTokens = new Map();

  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const path = url.pathname;

      if (request.method === "GET" && path === "/health") {
        return send(response, 200, { status: "ok", service: "collaboration-platform-server" });
      }

      if (request.method === "POST" && path === "/v1/sessions") {
        const body = await readJson(request);
        const sessionId = randomUUID();
        const ownerParticipantId = randomUUID();
        const session = createSession({
          id: sessionId,
          ownerId: ownerParticipantId,
          ownerDisplayName: body.displayName
        });
        const accessToken = newToken();
        const inviteToken = newToken();

        sessions.set(sessionId, session);
        accessTokens.set(tokenHash(accessToken), { sessionId, participantId: ownerParticipantId });
        inviteTokens.set(sessionId, tokenHash(inviteToken));

        return send(response, 201, {
          sessionId,
          participantId: ownerParticipantId,
          role: "owner",
          accessToken,
          inviteToken,
          session
        });
      }

      const joinMatch = /^\/v1\/sessions\/([0-9a-f-]+)\/join$/.exec(path);
      if (request.method === "POST" && joinMatch) {
        const sessionId = joinMatch[1];
        const body = await readJson(request);
        const expectedHash = inviteTokens.get(sessionId);
        const suppliedHash = typeof body.inviteToken === "string" ? tokenHash(body.inviteToken) : "";
        if (!expectedHash || suppliedHash !== expectedHash) {
          throw new HttpError(404, "Session or invitation not found.");
        }

        const session = sessions.get(sessionId);
        if (!session || session.status !== "active") {
          throw new HttpError(404, "Session or invitation not found.");
        }

        const participantId = randomUUID();
        const updated = joinSession(session, {
          participantId,
          displayName: body.displayName
        });
        const accessToken = newToken();

        sessions.set(sessionId, updated);
        accessTokens.set(tokenHash(accessToken), { sessionId, participantId });

        return send(response, 201, {
          sessionId,
          participantId,
          role: "viewer",
          accessToken
        });
      }

      const sessionMatch = /^\/v1\/sessions\/([0-9a-f-]+)$/.exec(path);
      if (request.method === "GET" && sessionMatch) {
        const sessionId = sessionMatch[1];
        const token = bearerToken(request);
        const identity = accessTokens.get(tokenHash(token));
        if (!identity || identity.sessionId !== sessionId) {
          throw new HttpError(401, "Invalid session credentials.");
        }
        const session = sessions.get(sessionId);
        if (!session) throw new HttpError(404, "Session not found.");
        return send(response, 200, { session });
      }

      const roleMatch = /^\/v1\/sessions\/([0-9a-f-]+)\/participants\/([0-9a-f-]+)$/.exec(path);
      if (request.method === "PATCH" && roleMatch) {
        const [, sessionId, targetId] = roleMatch;
        const token = bearerToken(request);
        const identity = accessTokens.get(tokenHash(token));
        if (!identity || identity.sessionId !== sessionId) {
          throw new HttpError(401, "Invalid session credentials.");
        }
        const body = await readJson(request);
        const session = sessions.get(sessionId);
        if (!session) throw new HttpError(404, "Session not found.");

        let updated;
        try {
          updated = changeParticipantRole(session, identity.participantId, targetId, body.role);
        } catch (error) {
          const status = /Only the session owner/.test(error.message) ? 403 : 400;
          throw new HttpError(status, error.message);
        }
        sessions.set(sessionId, updated);
        return send(response, 200, { session: updated });
      }

      const leaveMatch = /^\/v1\/sessions\/([0-9a-f-]+)\/participants\/me$/.exec(path);
      if (request.method === "DELETE" && leaveMatch) {
        const sessionId = leaveMatch[1];
        const token = bearerToken(request);
        const hash = tokenHash(token);
        const identity = accessTokens.get(hash);
        if (!identity || identity.sessionId !== sessionId) {
          throw new HttpError(401, "Invalid session credentials.");
        }

        const session = sessions.get(sessionId);
        if (!session) throw new HttpError(404, "Session not found.");
        const updated = leaveSession(session, identity.participantId);
        sessions.set(sessionId, updated);
        accessTokens.delete(hash);

        if (updated.status === "closed") {
          inviteTokens.delete(sessionId);
          for (const [key, value] of accessTokens) {
            if (value.sessionId === sessionId) accessTokens.delete(key);
          }
        }

        return send(response, 200, { status: updated.status });
      }

      throw new HttpError(404, "Route not found.");
    } catch (error) {
      if (response.headersSent) {
        response.destroy();
        return;
      }
      const status = error instanceof HttpError ? error.status : 400;
      send(response, status, { error: error.message || "Request failed." });
    }
  });

  return server;
}
