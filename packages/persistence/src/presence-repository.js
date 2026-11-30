import { subscribePostgresNotifications } from "./postgres-notification-listener.js";

const DEFAULT_LEASE_MS = 90_000;
const DEFAULT_MAX_CONNECTIONS_PER_SESSION = 32;
const DEFAULT_MAX_TOTAL_CONNECTIONS = 500;
const CONNECTION_ADMISSION_LOCK = 741923612;

export class PresenceCapacityError extends Error {
  constructor(scope) {
    super(scope === "session" ? "The collaboration session has reached its connection limit." :
      "The collaboration service has reached its global connection limit.");
    this.name = "PresenceCapacityError";
    this.code = "PRESENCE_CAPACITY_REACHED";
    this.scope = scope;
  }
}

function validateConnectionCaps(input) {
  const maxConnectionsPerSession = input.maxConnectionsPerSession ?? DEFAULT_MAX_CONNECTIONS_PER_SESSION;
  const maxTotalConnections = input.maxTotalConnections ?? DEFAULT_MAX_TOTAL_CONNECTIONS;
  if (!Number.isSafeInteger(maxConnectionsPerSession) ||
      maxConnectionsPerSession < 1 || maxConnectionsPerSession > 1000) {
    throw new RangeError("maxConnectionsPerSession must be an integer between 1 and 1000.");
  }
  if (!Number.isSafeInteger(maxTotalConnections) ||
      maxTotalConnections < 1 || maxTotalConnections > 5000) {
    throw new RangeError("maxTotalConnections must be an integer between 1 and 5000.");
  }
  return { maxConnectionsPerSession, maxTotalConnections };
}
const MIN_LEASE_MS = 10_000;
const MAX_LEASE_MS = 10 * 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DOCUMENT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function validateUuid(value, field) {
  if (typeof value !== "string" || !UUID.test(value)) {
    throw new TypeError(`${field} must be a valid UUID.`);
  }
}

function validateLeaseMs(value = DEFAULT_LEASE_MS) {
  if (!Number.isSafeInteger(value) || value < MIN_LEASE_MS || value > MAX_LEASE_MS) {
    throw new RangeError(`leaseMs must be between ${MIN_LEASE_MS} and ${MAX_LEASE_MS} milliseconds.`);
  }
  return value;
}

function validateParticipant(input) {
  validateUuid(input.gatewayId, "gatewayId");
  validateUuid(input.connectionId, "connectionId");
  validateUuid(input.sessionId, "sessionId");
  validateUuid(input.participantId, "participantId");
  if (typeof input.displayName !== "string" || !input.displayName.trim() || input.displayName.length > 80) {
    throw new TypeError("displayName must contain between 1 and 80 characters.");
  }
  if (!["owner", "editor", "viewer"].includes(input.role)) {
    throw new TypeError("role must be owner, editor, or viewer.");
  }
  return validateLeaseMs(input.leaseMs);
}

const presenceEvent = (sessionId, participantId) => JSON.stringify({ sessionId, participantId });

function validateAwarenessInput(input) {
  validateUuid(input.gatewayId, "gatewayId");
  validateUuid(input.connectionId, "connectionId");
  validateUuid(input.sessionId, "sessionId");
  validateUuid(input.participantId, "participantId");
  if (typeof input.documentId !== "string" || !DOCUMENT_ID.test(input.documentId)) {
    throw new TypeError("documentId must be a safe identifier of at most 128 characters.");
  }
  if (!input.state || typeof input.state !== "object" || Array.isArray(input.state)) {
    throw new TypeError("awareness state must be an object.");
  }
  let stateJson;
  try { stateJson = JSON.stringify(input.state); } catch {
    throw new TypeError("awareness state must be JSON serializable.");
  }
  if (typeof stateJson !== "string") throw new TypeError("awareness state must serialize to a JSON object.");
  if (Buffer.byteLength(stateJson, "utf8") > 4_096) {
    throw new RangeError("awareness state exceeds the 4096-byte limit.");
  }
  return stateJson;
}

function validateAwarenessReference({ sessionId, documentId }) {
  validateUuid(sessionId, "sessionId");
  if (typeof documentId !== "string" || !DOCUMENT_ID.test(documentId)) {
    throw new TypeError("documentId must be a safe identifier of at most 128 characters.");
  }
}


/**
 * PostgreSQL-backed per-connection presence leases.
 * Each socket owns an independent lease so late close events cannot decrement
 * a newer connection belonging to the same participant.
 */
export class PostgresPresenceRepository {
  constructor(pool) {
    if (!pool || typeof pool.connect !== "function") {
      throw new TypeError("A node-postgres compatible pool is required.");
    }
    this.pool = pool;
  }

  async #transaction(operation) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await operation(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try { await client.query("ROLLBACK"); } catch { /* preserve original error */ }
      throw error;
    } finally {
      client.release();
    }
  }

  async joinPresence(input) {
    const leaseMs = validateParticipant(input);
    const caps = validateConnectionCaps(input);
    return this.#transaction(async (client) => {
      await client.query("SELECT pg_advisory_xact_lock($1, 1)", [CONNECTION_ADMISSION_LOCK]);
      const counts = await client.query(
        `SELECT COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE session_id = $1)::int AS session_total
         FROM collaboration_presence_leases
         WHERE lease_expires_at > clock_timestamp()`,
        [input.sessionId]
      );
      const total = Number(counts.rows[0]?.total ?? 0);
      const sessionTotal = Number(counts.rows[0]?.session_total ?? 0);
      if (sessionTotal >= caps.maxConnectionsPerSession) throw new PresenceCapacityError("session");
      if (total >= caps.maxTotalConnections) throw new PresenceCapacityError("global");
      await client.query(
        `INSERT INTO collaboration_presence_leases
          (gateway_id, connection_id, session_id, participant_id, display_name, role, lease_expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, clock_timestamp() + ($7 * INTERVAL '1 millisecond'))`,
        [input.gatewayId, input.connectionId, input.sessionId, input.participantId,
          input.displayName.trim(), input.role, leaseMs]
      );
      await client.query(
        "SELECT pg_notify('collaboration_presence_events', $1)",
        [presenceEvent(input.sessionId, input.participantId)]
      );
      return { joined: true, connectionId: input.connectionId };
    });
  }

  async leavePresence({ gatewayId, connectionId }) {
    validateUuid(gatewayId, "gatewayId");
    validateUuid(connectionId, "connectionId");
    return this.#transaction(async (client) => {
      const deleted = await client.query(
        `DELETE FROM collaboration_presence_leases
         WHERE gateway_id = $1 AND connection_id = $2
         RETURNING session_id, participant_id`,
        [gatewayId, connectionId]
      );
      const row = deleted.rows[0];
      if (!row) return { removed: false };
      return { removed: true, sessionId: row.session_id, participantId: row.participant_id };
    });
  }

  async heartbeat({ gatewayId, connectionIds, leaseMs = DEFAULT_LEASE_MS }) {
    validateUuid(gatewayId, "gatewayId");
    validateLeaseMs(leaseMs);
    if (!Array.isArray(connectionIds)) throw new TypeError("connectionIds must be an array.");
    for (const connectionId of connectionIds) validateUuid(connectionId, "connectionId");
    if (connectionIds.length === 0) return [];
    return this.#transaction(async (client) => {
      await client.query("SELECT pg_advisory_xact_lock_shared($1, 1)", [CONNECTION_ADMISSION_LOCK]);
      const result = await client.query(
        `UPDATE collaboration_presence_leases
         SET lease_expires_at = clock_timestamp() + ($3 * INTERVAL '1 millisecond'),
             updated_at = clock_timestamp()
         WHERE gateway_id = $1 AND connection_id = ANY($2::uuid[])
           AND lease_expires_at > clock_timestamp()
         RETURNING connection_id`,
        [gatewayId, connectionIds, leaseMs]
      );
      return result.rows.map((row) => row.connection_id);
    });
  }

  async listActive({ sessionId }) {
    validateUuid(sessionId, "sessionId");
    const result = await this.pool.query(
      `SELECT leases.participant_id, participant.display_name,
              participant.role, COUNT(*)::int AS connections
       FROM collaboration_presence_leases AS leases
       JOIN session_participants AS participant
         ON participant.session_id = leases.session_id
        AND participant.id = leases.participant_id
       WHERE leases.session_id = $1 AND leases.lease_expires_at > clock_timestamp()
       GROUP BY leases.participant_id, participant.display_name, participant.role
       ORDER BY leases.participant_id ASC`,
      [sessionId]
    );
    return result.rows.map((row) => ({
      participantId: row.participant_id,
      displayName: row.display_name,
      role: row.role,
      connections: Number(row.connections),
      state: "active"
    }));
  }

  async expireLeases() {
    return this.#transaction(async (client) => {
      const result = await client.query(
        `WITH expired AS (
           DELETE FROM collaboration_presence_leases
           WHERE lease_expires_at <= clock_timestamp()
           RETURNING connection_id
         )
         SELECT COUNT(*)::int AS expired_count FROM expired`
      );
      return Number(result.rows[0]?.expired_count ?? 0);
    });
  }

  async setAwareness(input) {
    const stateJson = validateAwarenessInput(input);
    return this.#transaction(async (client) => {
      const stored = await client.query(
        `INSERT INTO collaboration_document_awareness_leases
          (gateway_id, connection_id, session_id, participant_id, document_id, state, updated_at)
         SELECT $1, $2, $3, $4, $5, $6::jsonb, clock_timestamp()
         WHERE EXISTS (
           SELECT 1 FROM collaboration_presence_leases
           WHERE gateway_id = $1 AND connection_id = $2 AND session_id = $3
             AND participant_id = $4 AND lease_expires_at > clock_timestamp()
         )
         ON CONFLICT (gateway_id, connection_id, document_id)
         DO UPDATE SET state = EXCLUDED.state, updated_at = clock_timestamp()
         WHERE collaboration_document_awareness_leases.session_id = EXCLUDED.session_id
           AND collaboration_document_awareness_leases.participant_id = EXCLUDED.participant_id
         RETURNING connection_id`,
        [input.gatewayId, input.connectionId, input.sessionId, input.participantId, input.documentId, stateJson]
      );
      if (!stored.rows[0]) return false;
      await client.query(
        "SELECT pg_notify('collaboration_awareness_events', $1)",
        [JSON.stringify({
          sessionId: input.sessionId, documentId: input.documentId,
          participantId: input.participantId, gatewayId: input.gatewayId
        })]
      );
      return true;
    });
  }

  async removeAwareness({ gatewayId, connectionId, documentId }) {
    validateUuid(gatewayId, "gatewayId");
    validateUuid(connectionId, "connectionId");
    if (typeof documentId !== "string" || !DOCUMENT_ID.test(documentId)) {
      throw new TypeError("documentId must be a safe identifier of at most 128 characters.");
    }
    return this.#transaction(async (client) => {
      const result = await client.query(
        `DELETE FROM collaboration_document_awareness_leases
         WHERE gateway_id = $1 AND connection_id = $2 AND document_id = $3
         RETURNING session_id, participant_id`,
        [gatewayId, connectionId, documentId]
      );
      return Boolean(result.rows[0]);
    });
  }

  async listAwareness({ sessionId, documentId }) {
    validateAwarenessReference({ sessionId, documentId });
    const result = await this.pool.query(
      `SELECT DISTINCT ON (awareness.participant_id)
              awareness.participant_id, awareness.state, awareness.updated_at
       FROM collaboration_document_awareness_leases AS awareness
       JOIN collaboration_presence_leases AS presence
         ON presence.gateway_id = awareness.gateway_id
        AND presence.connection_id = awareness.connection_id
        AND presence.session_id = awareness.session_id
        AND presence.participant_id = awareness.participant_id
       WHERE awareness.session_id = $1 AND awareness.document_id = $2
         AND presence.lease_expires_at > clock_timestamp()
       ORDER BY awareness.participant_id, awareness.updated_at DESC, awareness.gateway_id DESC, awareness.connection_id DESC`,
      [sessionId, documentId]
    );
    return result.rows.map((row) => ({
      participantId: row.participant_id,
      state: row.state,
      updatedAt: row.updated_at
    }));
  }

  async subscribe(listener, options = {}) {
    if (typeof listener !== "function") throw new TypeError("A presence event listener is required.");
    return subscribePostgresNotifications(this.pool, {
      ...options,
      channels: ["collaboration_presence_events", "collaboration_awareness_events"],
      listener: (channel, event) => {
        if (typeof event?.sessionId !== "string" || !UUID.test(event.sessionId) ||
            typeof event?.participantId !== "string" || !UUID.test(event.participantId)) return;
        if (channel === "collaboration_presence_events") return listener(event);
        if (channel === "collaboration_awareness_events") {
          if (typeof event?.documentId !== "string" || !DOCUMENT_ID.test(event.documentId) ||
              typeof event?.gatewayId !== "string" || !UUID.test(event.gatewayId)) return;
          return listener({ ...event, type: "awareness" });
        }
      }
    });
  }

  async removeGateway({ gatewayId }) {
    validateUuid(gatewayId, "gatewayId");
    return this.#transaction(async (client) => {
      const result = await client.query(
        `DELETE FROM collaboration_presence_leases
         WHERE gateway_id = $1
         RETURNING connection_id`,
        [gatewayId]
      );
      return result.rowCount ?? result.rows.length;
    });
  }
}

export class InMemoryPresenceRepository {
  #leases = new Map();
  #awareness = new Map();
  #listeners = new Set();

  #publish(event) {
    for (const listener of this.#listeners) {
      try { Promise.resolve(listener(event)).catch(() => {}); } catch { /* isolate subscribers */ }
    }
  }

  #publishAwareness(lease, documentId) {
    this.#publish({
      type: "awareness", sessionId: lease.sessionId, documentId,
      participantId: lease.participantId, gatewayId: lease.gatewayId
    });
  }

  #removeAwarenessForConnection(gatewayId, connectionId) {
    for (const [key, awareness] of this.#awareness) {
      if (awareness.gatewayId !== gatewayId || awareness.connectionId !== connectionId) continue;
      this.#awareness.delete(key);
      this.#publishAwareness(awareness, awareness.documentId);
    }
  }

  async subscribe(listener) {
    if (typeof listener !== "function") throw new TypeError("A presence event listener is required.");
    this.#listeners.add(listener);
    let closed = false;
    return async () => {
      if (closed) return;
      closed = true;
      this.#listeners.delete(listener);
    };
  }

  async joinPresence(input) {
    const leaseMs = validateParticipant(input);
    const caps = validateConnectionCaps(input);
    const now = Date.now();
    const activeLeases = [...this.#leases.values()].filter((lease) => lease.expiresAt > now);
    const sessionTotal = activeLeases.filter((lease) => lease.sessionId === input.sessionId).length;
    if (sessionTotal >= caps.maxConnectionsPerSession) throw new PresenceCapacityError("session");
    if (activeLeases.length >= caps.maxTotalConnections) throw new PresenceCapacityError("global");
    const key = JSON.stringify([input.gatewayId, input.connectionId]);
    if (this.#leases.has(key)) throw new Error("Presence connection lease already exists.");
    this.#leases.set(key, {
      gatewayId: input.gatewayId,
      connectionId: input.connectionId,
      sessionId: input.sessionId,
      participantId: input.participantId,
      displayName: input.displayName.trim(),
      role: input.role,
      expiresAt: Date.now() + leaseMs
    });
    this.#publish({ sessionId: input.sessionId, participantId: input.participantId });
    return { joined: true, connectionId: input.connectionId };
  }

  async leavePresence({ gatewayId, connectionId }) {
    validateUuid(gatewayId, "gatewayId");
    validateUuid(connectionId, "connectionId");
    const key = JSON.stringify([gatewayId, connectionId]);
    const lease = this.#leases.get(key);
    if (!lease) return { removed: false };
    this.#removeAwarenessForConnection(gatewayId, connectionId);
    this.#leases.delete(key);
    this.#publish({ sessionId: lease.sessionId, participantId: lease.participantId });
    return { removed: true, sessionId: lease.sessionId, participantId: lease.participantId };
  }

  async setAwareness(input) {
    const stateJson = validateAwarenessInput(input);
    const leaseKey = JSON.stringify([input.gatewayId, input.connectionId]);
    const lease = this.#leases.get(leaseKey);
    if (!lease || lease.sessionId !== input.sessionId || lease.participantId !== input.participantId ||
        lease.expiresAt <= Date.now()) return false;
    const key = JSON.stringify([input.gatewayId, input.connectionId, input.documentId]);
    const latestParticipantUpdate = Math.max(0, ...[...this.#awareness.values()]
      .filter((item) => item.sessionId === input.sessionId && item.documentId === input.documentId &&
        item.participantId === input.participantId)
      .map((item) => item.updatedAt));
    this.#awareness.set(key, {
      gatewayId: input.gatewayId, connectionId: input.connectionId,
      sessionId: input.sessionId, participantId: input.participantId,
      documentId: input.documentId, state: JSON.parse(stateJson),
      updatedAt: Math.max(Date.now(), latestParticipantUpdate + 1)
    });
    this.#publishAwareness(lease, input.documentId);
    return true;
  }

  async removeAwareness({ gatewayId, connectionId, documentId }) {
    validateUuid(gatewayId, "gatewayId");
    validateUuid(connectionId, "connectionId");
    if (typeof documentId !== "string" || !DOCUMENT_ID.test(documentId)) {
      throw new TypeError("documentId must be a safe identifier of at most 128 characters.");
    }
    const key = JSON.stringify([gatewayId, connectionId, documentId]);
    const awareness = this.#awareness.get(key);
    if (!awareness) return false;
    this.#awareness.delete(key);
    this.#publishAwareness(awareness, documentId);
    return true;
  }

  async listAwareness({ sessionId, documentId }) {
    validateAwarenessReference({ sessionId, documentId });
    const now = Date.now();
    const participants = new Map();
    for (const awareness of this.#awareness.values()) {
      const lease = this.#leases.get(JSON.stringify([awareness.gatewayId, awareness.connectionId]));
      if (!lease || lease.expiresAt <= now || awareness.sessionId !== sessionId ||
          awareness.documentId !== documentId) continue;
      const current = participants.get(awareness.participantId);
      if (!current || awareness.updatedAt > current.updatedAt) {
        participants.set(awareness.participantId, {
          participantId: awareness.participantId,
          state: awareness.state,
          updatedAt: awareness.updatedAt
        });
      }
    }
    return [...participants.values()].sort((a, b) => a.participantId.localeCompare(b.participantId));
  }

  async heartbeat({ gatewayId, connectionIds, leaseMs = DEFAULT_LEASE_MS }) {
    validateUuid(gatewayId, "gatewayId");
    validateLeaseMs(leaseMs);
    if (!Array.isArray(connectionIds)) throw new TypeError("connectionIds must be an array.");
    for (const connectionId of connectionIds) validateUuid(connectionId, "connectionId");
    const allowed = new Set(connectionIds);
    const now = Date.now();
    const refreshed = [];
    for (const lease of this.#leases.values()) {
      if (lease.gatewayId === gatewayId && allowed.has(lease.connectionId) && lease.expiresAt > now) {
        lease.expiresAt = now + leaseMs;
        refreshed.push(lease.connectionId);
      }
    }
    return refreshed;
  }

  async listActive({ sessionId }) {
    validateUuid(sessionId, "sessionId");
    const now = Date.now();
    const participants = new Map();
    for (const [key, lease] of this.#leases) {
      if (lease.expiresAt <= now) continue;
      if (lease.sessionId !== sessionId) continue;
      const current = participants.get(lease.participantId);
      participants.set(lease.participantId, {
        participantId: lease.participantId,
        displayName: lease.displayName,
        role: lease.role,
        connections: (current?.connections ?? 0) + 1,
        state: "active"
      });
    }
    return [...participants.values()].sort((a, b) => a.participantId.localeCompare(b.participantId));
  }

  async expireLeases() {
    const now = Date.now();
    let expired = 0;
    const changed = new Map();
    for (const [key, lease] of this.#leases) {
      if (lease.expiresAt <= now) {
        this.#removeAwarenessForConnection(lease.gatewayId, lease.connectionId);
        this.#leases.delete(key);
        changed.set(JSON.stringify([lease.sessionId, lease.participantId]), lease);
        expired += 1;
      }
    }
    for (const lease of changed.values()) this.#publish({ sessionId: lease.sessionId, participantId: lease.participantId });
    return expired;
  }

  async removeGateway({ gatewayId }) {
    validateUuid(gatewayId, "gatewayId");
    let removed = 0;
    const changed = new Map();
    for (const [key, lease] of this.#leases) {
      if (lease.gatewayId === gatewayId) {
        this.#removeAwarenessForConnection(lease.gatewayId, lease.connectionId);
        this.#leases.delete(key);
        changed.set(JSON.stringify([lease.sessionId, lease.participantId]), lease);
        removed += 1;
      }
    }
    for (const lease of changed.values()) this.#publish({ sessionId: lease.sessionId, participantId: lease.participantId });
    return removed;
  }
}
