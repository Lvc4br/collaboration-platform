import { createServer } from "node:http";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createSession } from "../../../packages/sessions/src/index.js";
import { InMemorySessionRepository } from "../../../packages/persistence/src/index.js";

const BODY_LIMIT = 8 * 1024;
const READINESS_CHECK_TIMEOUT_MS = 2500;
const RATE_LIMIT_WINDOW_MS = 60_000;
const DEFAULT_RATE_LIMITS = Object.freeze({
  createSession: 10,
  joinSession: 20,
  readSession: 120,
  changeRole: 30,
  leaveSession: 20,
  rotateInvitation: 10,
  revokeInvitation: 10,
  refreshCredential: 30
});
const tokenHash = (token) => createHash("sha256").update(token).digest("hex");
const newToken = () => randomBytes(32).toString("base64url");
const pendingRequestsByServer = new WeakMap();

export async function drainCollaborationServerRequests(server) {
  const pendingRequests = pendingRequestsByServer.get(server);
  if (!pendingRequests) return;
  while (pendingRequests.size > 0) {
    await Promise.allSettled([...pendingRequests]);
  }
}

class HttpError extends Error {
  constructor(status, message, headers = {}) {
    super(message);
    this.status = status;
    this.headers = headers;
  }
}

function send(response, status, data, headers = {}) {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...headers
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

export function createCollaborationServer({
  repository = new InMemorySessionRepository(),
  rateLimits = {},
  consumeHttpRateLimit,
  invitationLifetimeMs = 24 * 60 * 60 * 1000,
  accessTokenLifetimeMs = 10 * 60 * 1000,
  refreshIdleLifetimeMs = 30 * 24 * 60 * 60 * 1000,
  refreshAbsoluteLifetimeMs = 90 * 24 * 60 * 60 * 1000,
  now = () => Date.now(),
  onParticipantRoleChanged,
  onParticipantLeft,
  onSessionClosed,
  onOutboxDispatch,
  onOutboxListDeadLetters,
  onOutboxReplayDeadLetter,
  outboxDispatchSecret,
  onReadinessCheck = async () => true
} = {}) {
  if (!Number.isSafeInteger(invitationLifetimeMs) ||
      invitationLifetimeMs < 5 * 60 * 1000 ||
      invitationLifetimeMs > 7 * 24 * 60 * 60 * 1000) {
    throw new RangeError("invitationLifetimeMs must be between 5 minutes and 7 days.");
  }
  if (!Number.isSafeInteger(refreshIdleLifetimeMs) || refreshIdleLifetimeMs < 24 * 60 * 60 * 1000 ||
      refreshIdleLifetimeMs > 30 * 24 * 60 * 60 * 1000) {
    throw new RangeError("refreshIdleLifetimeMs must be between 1 and 30 days.");
  }
  if (!Number.isSafeInteger(refreshAbsoluteLifetimeMs) ||
      refreshAbsoluteLifetimeMs < refreshIdleLifetimeMs ||
      refreshAbsoluteLifetimeMs > 90 * 24 * 60 * 60 * 1000) {
    throw new RangeError("refreshAbsoluteLifetimeMs must be at least the inactivity lifetime and no more than 90 days.");
  }
  // During the legacy-client compatibility window, access tokens intentionally
  // remain valid until the credential family's absolute expiry. Once refresh is
  // enabled, the entrypoint supplies the configured short access-token lifetime.
  if (!Number.isSafeInteger(accessTokenLifetimeMs) ||
      accessTokenLifetimeMs < 60_000 ||
      accessTokenLifetimeMs > refreshAbsoluteLifetimeMs) {
    throw new RangeError("accessTokenLifetimeMs must be at least 1 minute and no greater than refreshAbsoluteLifetimeMs.");
  }
  if (typeof now !== "function") throw new TypeError("now must be a function.");
  if (consumeHttpRateLimit !== undefined && typeof consumeHttpRateLimit !== "function") {
    throw new TypeError("consumeHttpRateLimit must be a function.");
  }
  if (typeof onReadinessCheck !== "function") throw new TypeError("onReadinessCheck must be a function.");
  const outboxOperatorConfigured = onOutboxListDeadLetters !== undefined || onOutboxReplayDeadLetter !== undefined;
  if ((onOutboxDispatch === undefined) !== (outboxDispatchSecret === undefined) ||
      (outboxOperatorConfigured && (!onOutboxListDeadLetters || !onOutboxReplayDeadLetter || !outboxDispatchSecret))) {
    throw new TypeError("Outbox callbacks and outboxDispatchSecret must be configured together.");
  }
  if (onOutboxDispatch !== undefined && typeof onOutboxDispatch !== "function") {
    throw new TypeError("onOutboxDispatch must be a function.");
  }
  if (onOutboxListDeadLetters !== undefined && typeof onOutboxListDeadLetters !== "function") {
    throw new TypeError("onOutboxListDeadLetters must be a function.");
  }
  if (onOutboxReplayDeadLetter !== undefined && typeof onOutboxReplayDeadLetter !== "function") {
    throw new TypeError("onOutboxReplayDeadLetter must be a function.");
  }
  if (outboxDispatchSecret !== undefined &&
      (typeof outboxDispatchSecret !== "string" || Buffer.byteLength(outboxDispatchSecret) < 32)) {
    throw new TypeError("outboxDispatchSecret must contain at least 32 bytes.");
  }
  const limits = { ...DEFAULT_RATE_LIMITS, ...rateLimits };
  for (const [name, limit] of Object.entries(limits)) {
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new RangeError(`Rate limit ${name} must be a positive safe integer.`);
    }
  }
  const rateLimitBuckets = new Map();
  let rateLimitOperations = 0;

  async function enforceRateLimit(request, key) {
    const limit = limits[key];
    if (limit === undefined) throw new TypeError(`Unknown rate limit: ${key}`);
    const currentTime = now();
    const address = request.socket.remoteAddress ?? "unknown";
    const bucketKey = `${address}:${key}`;
    if (consumeHttpRateLimit) {
      const bucketHash = createHash("sha256").update(bucketKey).digest("hex");
      const result = await consumeHttpRateLimit({ bucketHash, limit, windowMs: RATE_LIMIT_WINDOW_MS });
      if (!result?.allowed) {
        const retryAfter = Number.isSafeInteger(result?.retryAfterSeconds)
          ? Math.max(1, result.retryAfterSeconds) : 60;
        throw new HttpError(429, "Too many requests. Retry after the rate-limit window.", {
          "retry-after": String(retryAfter)
        });
      }
      return;
    }
    let bucket = rateLimitBuckets.get(bucketKey);
    if (!bucket) {
      if (rateLimitBuckets.size >= 10_000) {
        for (const [existingKey, item] of rateLimitBuckets) {
          if (currentTime - item.startedAt >= RATE_LIMIT_WINDOW_MS) rateLimitBuckets.delete(existingKey);
        }
        if (rateLimitBuckets.size >= 10_000) {
          throw new HttpError(429, "Rate-limit capacity is temporarily exhausted.", { "retry-after": "60" });
        }
      }
      bucket = { startedAt: currentTime, count: 0 };
      rateLimitBuckets.set(bucketKey, bucket);
    } else if (currentTime - bucket.startedAt >= RATE_LIMIT_WINDOW_MS) {
      bucket.startedAt = currentTime;
      bucket.count = 0;
    }
    if (bucket.count >= limit) {
      const retryAfter = Math.max(1, Math.ceil((RATE_LIMIT_WINDOW_MS - (currentTime - bucket.startedAt)) / 1000));
      throw new HttpError(429, "Too many requests. Retry after the rate-limit window.", { "retry-after": String(retryAfter) });
    }
    bucket.count += 1;
    if (++rateLimitOperations % 256 === 0) {
      for (const [key, item] of rateLimitBuckets) {
        if (currentTime - item.startedAt >= RATE_LIMIT_WINDOW_MS) rateLimitBuckets.delete(key);
      }
    }
  }

  const pendingRequests = new Set();
  const server = createServer((request, response) => {
    const requestTask = (async () => {
      try {
        const url = new URL(request.url ?? "/", "http://127.0.0.1");
        const path = url.pathname;

        if (request.method === "GET" && (path === "/health" || path === "/live")) {
          return send(response, 200, { status: "ok", service: "collaboration-platform-server" });
        }

        if (request.method === "GET" && path === "/ready") {
          let timeout;
          try {
            const ready = await Promise.race([
              onReadinessCheck(),
              new Promise((_, reject) => {
                timeout = setTimeout(
                  () => reject(new Error("Readiness check timed out.")),
                  READINESS_CHECK_TIMEOUT_MS
                );
              })
            ]);
            if (ready === false) throw new Error("Readiness check failed.");
            return send(response, 200, { status: "ready", service: "collaboration-platform-server" });
          } catch {
            return send(response, 503, {
              status: "not_ready",
              service: "collaboration-platform-server"
            });
          } finally {
            clearTimeout(timeout);
          }
        }

        if ((request.method === "GET" || request.method === "POST") &&
            path.startsWith("/internal/outbox/dead-letters")) {
          if (!onOutboxListDeadLetters || !onOutboxReplayDeadLetter || !outboxDispatchSecret) {
            throw new HttpError(404, "Route not found.");
          }
          const match = /^Bearer (.+)$/.exec(request.headers.authorization ?? "");
          const supplied = match ? Buffer.from(match[1]) : Buffer.alloc(0);
          const expected = Buffer.from(outboxDispatchSecret);
          if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
            throw new HttpError(401, "A valid outbox operator credential is required.");
          }
          if (request.method === "GET" && path === "/internal/outbox/dead-letters") {
            const rawLimit = url.searchParams.get("limit");
            const limit = rawLimit === null ? 50 : Number(rawLimit);
            if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
              throw new HttpError(400, "limit must be an integer between 1 and 100.");
            }
            const events = await onOutboxListDeadLetters({ limit });
            return send(response, 200, { events });
          }
          const replayMatch = /^\/internal\/outbox\/dead-letters\/([^/]+)\/replay$/.exec(path);
          if (request.method === "POST" && replayMatch) {
            let eventId;
            try { eventId = decodeURIComponent(replayMatch[1]); }
            catch { throw new HttpError(400, "eventId is invalid."); }
            const body = await readJson(request);
            try {
              const result = await onOutboxReplayDeadLetter({
                eventId,
                operatorLabel: body.operatorLabel,
                reason: body.reason
              });
              if (!result.replayed) throw new HttpError(409, "Event is no longer dead-lettered.");
              return send(response, 200, result);
            } catch (error) {
              if (error instanceof HttpError) throw error;
              if (error instanceof TypeError) throw new HttpError(400, error.message);
              throw error;
            }
          }
          throw new HttpError(404, "Route not found.");
        }

        if ((request.method === "GET" || request.method === "POST") &&
            path === "/internal/outbox/dispatch") {
          if (!onOutboxDispatch || !outboxDispatchSecret) {
            throw new HttpError(404, "Route not found.");
          }
          const match = /^Bearer (.+)$/.exec(request.headers.authorization ?? "");
          const supplied = match ? Buffer.from(match[1]) : Buffer.alloc(0);
          const expected = Buffer.from(outboxDispatchSecret);
          if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
            throw new HttpError(401, "A valid outbox dispatch credential is required.");
          }
          const result = await onOutboxDispatch();
          return send(response, 200, { status: "ok", ...result });
        }

        if (request.method === "POST" && path === "/v1/credentials/refresh") {
          await enforceRateLimit(request, "refreshCredential");
          const body = await readJson(request);
          if (typeof body.refreshToken !== "string" || !/^[A-Za-z0-9_-]{40,100}$/.test(body.refreshToken) ||
              typeof body.operationId !== "string" ||
              !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.operationId)) {
            throw new HttpError(400, "A valid refresh token and operation ID are required.");
          }
          const accessToken = newToken();
          const refreshToken = newToken();
          const result = await repository.rotateRefreshToken({
            refreshTokenHash: tokenHash(body.refreshToken),
            operationId: body.operationId,
            accessTokenHash: tokenHash(accessToken),
            nextRefreshTokenHash: tokenHash(refreshToken),
            accessLifetimeMs: accessTokenLifetimeMs,
            refreshIdleLifetimeMs
          });
          if (result.status === "already_rotated") {
            throw new HttpError(409, "This refresh operation already completed. Rejoin the session if the new credentials were not saved.");
          }
          if (result.status !== "rotated") {
            throw new HttpError(401, "Session credentials are invalid, expired, or revoked.");
          }
          return send(response, 200, {
            accessToken,
            refreshToken,
            accessExpiresAt: result.credentials.accessExpiresAt,
            refreshExpiresAt: result.credentials.refreshExpiresAt,
            refreshAbsoluteExpiresAt: result.credentials.refreshAbsoluteExpiresAt
          });
        }

        if (request.method === "POST" && path === "/v1/sessions") {
          await enforceRateLimit(request, "createSession");
          const body = await readJson(request);
          const sessionId = randomUUID();
          const ownerParticipantId = randomUUID();
          const session = createSession({
            id: sessionId,
            ownerId: ownerParticipantId,
            ownerDisplayName: body.displayName
          });
          const accessToken = newToken();
          const refreshToken = newToken();
          const credentialFamilyId = randomUUID();
          const inviteToken = newToken();
          const inviteExpiresAt = new Date(now() + invitationLifetimeMs).toISOString();

          const credentials = await repository.createSession({
            session,
            accessTokenHash: tokenHash(accessToken),
            refreshTokenHash: tokenHash(refreshToken),
            familyId: credentialFamilyId,
            accessLifetimeMs: accessTokenLifetimeMs,
            refreshIdleLifetimeMs,
            refreshAbsoluteLifetimeMs,
            inviteTokenHash: tokenHash(inviteToken),
            inviteExpiresAt
          });

          return send(response, 201, {
            sessionId,
            participantId: ownerParticipantId,
            role: "owner",
            accessToken,
            refreshToken,
            accessExpiresAt: credentials.accessExpiresAt,
            refreshExpiresAt: credentials.refreshExpiresAt,
            refreshAbsoluteExpiresAt: credentials.refreshAbsoluteExpiresAt,
            inviteToken,
            inviteExpiresAt,
            session
          });
        }

        const joinMatch = /^\/v1\/sessions\/([0-9a-f-]+)\/join$/.exec(path);
        if (request.method === "POST" && joinMatch) {
          await enforceRateLimit(request, "joinSession");
          const sessionId = joinMatch[1];
          const body = await readJson(request);
          const accessToken = newToken();
          const refreshToken = newToken();
          const credentialFamilyId = randomUUID();
          const joinedAt = new Date().toISOString();
          const participantId = randomUUID();
          const joined = await repository.joinSession({
            sessionId,
            inviteTokenHash: typeof body.inviteToken === "string" ? tokenHash(body.inviteToken) : "",
            participant: {
              id: participantId,
              displayName: body.displayName,
              joinedAt
            },
            accessTokenHash: tokenHash(accessToken),
            refreshTokenHash: tokenHash(refreshToken),
            familyId: credentialFamilyId,
            accessLifetimeMs: accessTokenLifetimeMs,
            refreshIdleLifetimeMs,
            refreshAbsoluteLifetimeMs
          });
          if (!joined) throw new HttpError(404, "Session or invitation not found.");

          return send(response, 201, {
            sessionId,
            participantId,
            role: "viewer",
            accessToken,
            refreshToken,
            accessExpiresAt: joined.credentials.accessExpiresAt,
            refreshExpiresAt: joined.credentials.refreshExpiresAt,
            refreshAbsoluteExpiresAt: joined.credentials.refreshAbsoluteExpiresAt
          });
        }

        const invitationMatch = /^\/v1\/sessions\/([0-9a-f-]+)\/invitation(?:\/(rotate))?$/.exec(path);
        if (invitationMatch && (request.method === "POST" || request.method === "DELETE")) {
          const [, sessionId, rotatePath] = invitationMatch;
          const rotate = request.method === "POST" && rotatePath === "rotate";
          const revoke = request.method === "DELETE" && rotatePath === undefined;
          if (!rotate && !revoke) throw new HttpError(404, "Route not found.");
          await enforceRateLimit(request, rotate ? "rotateInvitation" : "revokeInvitation");

          const identity = await repository.getAccessIdentity(tokenHash(bearerToken(request)));
          if (!identity || identity.sessionId !== sessionId) {
            throw new HttpError(401, "Invalid session credentials.");
          }

          try {
            if (rotate) {
              const inviteToken = newToken();
              const inviteExpiresAt = new Date(now() + invitationLifetimeMs).toISOString();
              const rotated = await repository.rotateInvitation({
                sessionId,
                actorId: identity.participantId,
                inviteTokenHash: tokenHash(inviteToken),
                inviteExpiresAt
              });
              if (!rotated) throw new HttpError(404, "Session invitation not found.");
              return send(response, 200, { inviteToken, inviteExpiresAt });
            }

            const revoked = await repository.revokeInvitation({
              sessionId,
              actorId: identity.participantId
            });
            return send(response, 200, { revoked });
          } catch (error) {
            if (error instanceof HttpError) throw error;
            if (/Only the session owner/.test(error.message)) {
              throw new HttpError(403, "Only the session owner can manage its invitation.");
            }
            throw error;
          }
        }

        const sessionMatch = /^\/v1\/sessions\/([0-9a-f-]+)$/.exec(path);
        if (request.method === "GET" && sessionMatch) {
          await enforceRateLimit(request, "readSession");
          const sessionId = sessionMatch[1];
          const identity = await repository.getAccessIdentity(tokenHash(bearerToken(request)));
          if (!identity || identity.sessionId !== sessionId) {
            throw new HttpError(401, "Invalid session credentials.");
          }
          const session = await repository.getSession(sessionId);
          if (!session) throw new HttpError(404, "Session not found.");
          return send(response, 200, { session });
        }

        const roleMatch = /^\/v1\/sessions\/([0-9a-f-]+)\/participants\/([0-9a-f-]+)$/.exec(path);
        if (request.method === "PATCH" && roleMatch) {
          await enforceRateLimit(request, "changeRole");
          const [, sessionId, targetId] = roleMatch;
          const identity = await repository.getAccessIdentity(tokenHash(bearerToken(request)));
          if (!identity || identity.sessionId !== sessionId) {
            throw new HttpError(401, "Invalid session credentials.");
          }
          const body = await readJson(request);
          let session;
          try {
            session = await repository.changeParticipantRole({
              sessionId,
              actorId: identity.participantId,
              targetId,
              role: body.role
            });
          } catch (error) {
            const message = error instanceof Error ? error.message : "";
            if (message === "Only the session owner can change participant roles.") {
              throw new HttpError(403, message);
            }
            if ([
              "Cannot change permissions in a closed session.",
              "Role must be editor or viewer.",
              "Target participant is not in this session.",
              "The owner role cannot be reassigned."
            ].includes(message)) {
              throw new HttpError(400, message);
            }
            // Unknown failures (for example, database/network errors) must reach
            // the generic handler instead of being exposed as client validation.
            throw error;
          }
          if (!session) throw new HttpError(404, "Session not found.");
          try {
            await onParticipantRoleChanged?.({ sessionId, participantId: targetId, role: body.role });
            if (onOutboxDispatch) await onOutboxDispatch();
          } catch {
            // The role is already committed. Notifications are best-effort; clients
            // also reconcile permissions from the authoritative session API.
          }
          return send(response, 200, { session });
        }

        const leaveMatch = /^\/v1\/sessions\/([0-9a-f-]+)\/participants\/me$/.exec(path);
        if (request.method === "DELETE" && leaveMatch) {
          await enforceRateLimit(request, "leaveSession");
          const sessionId = leaveMatch[1];
          const accessToken = bearerToken(request);
          const accessTokenHash = tokenHash(accessToken);
          const identity = await repository.getAccessIdentity(accessTokenHash);
          if (!identity || identity.sessionId !== sessionId) {
            throw new HttpError(401, "Invalid session credentials.");
          }

          const status = await repository.leaveSession({
            sessionId,
            participantId: identity.participantId,
            accessTokenHash
          });
          if (!status) throw new HttpError(404, "Session or participant not found.");
          try {
            if (status === "closed") await onSessionClosed?.({ sessionId });
            else await onParticipantLeft?.({ sessionId, participantId: identity.participantId });
          } catch {
            // Credential/session state is already committed. Realtime gateways
            // also revalidate access on every message and heartbeat; notification
            // delivery is an additional prompt revocation path.
          }
          return send(response, 200, { status });
        }

        throw new HttpError(404, "Route not found.");
      } catch (error) {
        if (response.headersSent) {
          response.destroy();
          return;
        }
        const knownClientError = error instanceof HttpError;
        const status = knownClientError ? error.status : 500;
        const message = knownClientError
          ? error.message
          : "Internal server error.";
        send(response, status, { error: message }, knownClientError ? error.headers : {});
      }
    })();
    pendingRequests.add(requestTask);
    void requestTask.catch(() => {}).finally(() => pendingRequests.delete(requestTask));
  });
  pendingRequestsByServer.set(server, pendingRequests);

  return server;
}
