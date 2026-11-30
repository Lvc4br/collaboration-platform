import { subscribePostgresNotifications } from "./postgres-notification-listener.js";

const DEFAULT_LEASE_MS = 90_000;
const MIN_LEASE_MS = 10_000;
const MAX_LEASE_MS = 10 * 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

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
    return this.#transaction(async (client) => {
      await client.query(
        `INSERT INTO collaboration_presence_leases
          (gateway_id, connection_id, session_id, participant_id, display_name, role, lease_expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, NOW() + ($7 * INTERVAL '1 millisecond'))`,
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
      await client.query(
        "SELECT pg_notify('collaboration_presence_events', $1)",
        [presenceEvent(row.session_id, row.participant_id)]
      );
      return { removed: true, sessionId: row.session_id, participantId: row.participant_id };
    });
  }

  async heartbeat({ gatewayId, connectionIds, leaseMs = DEFAULT_LEASE_MS }) {
    validateUuid(gatewayId, "gatewayId");
    validateLeaseMs(leaseMs);
    if (!Array.isArray(connectionIds)) throw new TypeError("connectionIds must be an array.");
    for (const connectionId of connectionIds) validateUuid(connectionId, "connectionId");
    if (connectionIds.length === 0) return [];
    const result = await this.pool.query(
      `UPDATE collaboration_presence_leases
       SET lease_expires_at = NOW() + ($3 * INTERVAL '1 millisecond'), updated_at = NOW()
       WHERE gateway_id = $1 AND connection_id = ANY($2::uuid[]) AND lease_expires_at > NOW()
       RETURNING connection_id`,
      [gatewayId, connectionIds, leaseMs]
    );
    return result.rows.map((row) => row.connection_id);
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
       WHERE leases.session_id = $1 AND leases.lease_expires_at > NOW()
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
           WHERE lease_expires_at <= NOW()
           RETURNING session_id, participant_id
         ), changed AS (
           SELECT DISTINCT session_id, participant_id FROM expired
         ), notified AS (
           SELECT pg_notify('collaboration_presence_events',
             json_build_object('sessionId', session_id, 'participantId', participant_id)::text)
           FROM changed
         )
         SELECT (SELECT COUNT(*)::int FROM expired) AS expired_count,
                (SELECT COUNT(*)::int FROM notified) AS events_published`
      );
      return Number(result.rows[0]?.expired_count ?? 0);
    });
  }

  async subscribe(listener, options = {}) {
    if (typeof listener !== "function") throw new TypeError("A presence event listener is required.");
    return subscribePostgresNotifications(this.pool, {
      ...options,
      channels: ["collaboration_presence_events"],
      listener: (_channel, event) => {
        if (typeof event?.sessionId !== "string" || !UUID.test(event.sessionId) ||
            typeof event?.participantId !== "string" || !UUID.test(event.participantId)) return;
        return listener(event);
      }
    });
  }

  async removeGateway({ gatewayId }) {
    validateUuid(gatewayId, "gatewayId");
    return this.#transaction(async (client) => {
      const result = await client.query(
        `WITH removed AS (
           DELETE FROM collaboration_presence_leases
           WHERE gateway_id = $1
           RETURNING session_id, participant_id
         ), changed AS (
           SELECT DISTINCT session_id, participant_id FROM removed
         ), notified AS (
           SELECT pg_notify('collaboration_presence_events',
             json_build_object('sessionId', session_id, 'participantId', participant_id)::text)
           FROM changed
         )
         SELECT (SELECT COUNT(*)::int FROM removed) AS removed_count,
                (SELECT COUNT(*)::int FROM notified) AS events_published`,
        [gatewayId]
      );
      return Number(result.rows[0]?.removed_count ?? 0);
    });
  }
}

export class InMemoryPresenceRepository {
  #leases = new Map();
  #listeners = new Set();

  #publish(sessionId, participantId) {
    const event = { sessionId, participantId };
    for (const listener of this.#listeners) {
      try { Promise.resolve(listener(event)).catch(() => {}); } catch { /* isolate subscribers */ }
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
    this.#publish(input.sessionId, input.participantId);
    return { joined: true, connectionId: input.connectionId };
  }

  async leavePresence({ gatewayId, connectionId }) {
    validateUuid(gatewayId, "gatewayId");
    validateUuid(connectionId, "connectionId");
    const key = JSON.stringify([gatewayId, connectionId]);
    const lease = this.#leases.get(key);
    if (!lease) return { removed: false };
    this.#leases.delete(key);
    this.#publish(lease.sessionId, lease.participantId);
    return { removed: true, sessionId: lease.sessionId, participantId: lease.participantId };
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
      if (lease.expiresAt <= now) {
        this.#leases.delete(key);
        continue;
      }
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
        this.#leases.delete(key);
        changed.set(JSON.stringify([lease.sessionId, lease.participantId]), lease);
        expired += 1;
      }
    }
    for (const lease of changed.values()) this.#publish(lease.sessionId, lease.participantId);
    return expired;
  }

  async removeGateway({ gatewayId }) {
    validateUuid(gatewayId, "gatewayId");
    let removed = 0;
    const changed = new Map();
    for (const [key, lease] of this.#leases) {
      if (lease.gatewayId === gatewayId) {
        this.#leases.delete(key);
        changed.set(JSON.stringify([lease.sessionId, lease.participantId]), lease);
        removed += 1;
      }
    }
    for (const lease of changed.values()) this.#publish(lease.sessionId, lease.participantId);
    return removed;
  }
}
