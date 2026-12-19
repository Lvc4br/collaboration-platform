import { createHash, randomUUID } from "node:crypto";
import { subscribePostgresNotifications } from "./postgres-notification-listener.js";

const DEFAULT_LEASE_MS = 90_000;
const DEFAULT_MAX_CONNECTIONS_PER_SESSION = 32;
const DEFAULT_MAX_TOTAL_CONNECTIONS = 500;
const CONNECTION_ADMISSION_LOCK = 741923612;

export class PresenceSessionUnavailableError extends Error {
  constructor() {
    super("The collaboration session or participant is no longer active.");
    this.name = "PresenceSessionUnavailableError";
    this.code = "PRESENCE_SESSION_UNAVAILABLE";
  }
}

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
const DEFAULT_EXPIRY_BATCH_SIZE = 500;
const MAX_EXPIRY_BATCH_SIZE = 5_000;
const MIN_LEASE_MS = 10_000;
const MAX_LEASE_MS = 10 * 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DOCUMENT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const RATE_LIMIT_EVENT_TYPES = new Set([
  "presence.update", "document.open", "document.sync.request",
  "document.update", "document.awareness", "document.close",
  "document.transfer.start", "document.transfer.chunk", "document.transfer.control",
  "terminal.request", "terminal.grant", "terminal.deny", "terminal.input",
  "terminal.output", "terminal.resize", "terminal.close", "terminal.exit"
]);
const DEFAULT_RATE_LIMIT_PRUNE_BATCH_SIZE = 500;
const MAX_RATE_LIMIT_PRUNE_BATCH_SIZE = 5_000;

function validateUuid(value, field) {
  if (typeof value !== "string" || !UUID.test(value)) {
    throw new TypeError(`${field} must be a valid UUID.`);
  }
}

function validateExpiryBatchSize(value = DEFAULT_EXPIRY_BATCH_SIZE) {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_EXPIRY_BATCH_SIZE) {
    throw new RangeError(`expiry batch size must be between 1 and ${MAX_EXPIRY_BATCH_SIZE}.`);
  }
  return value;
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
  const serializedState = JSON.parse(stateJson);
  if (!serializedState || typeof serializedState !== "object" || Array.isArray(serializedState)) {
    throw new TypeError("awareness state must serialize to a JSON object.");
  }
  if (Buffer.byteLength(stateJson, "utf8") > 4_096) {
    throw new RangeError("awareness state exceeds the 4096-byte limit.");
  }
  return stateJson;
}



function validateRateLimitInput({ sessionId, participantId, eventType, limit }) {
  validateUuid(sessionId, "sessionId");
  validateUuid(participantId, "participantId");
  if (!RATE_LIMIT_EVENT_TYPES.has(eventType)) {
    throw new TypeError("eventType is not a supported realtime rate-limit bucket.");
  }
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10_000) {
    throw new RangeError("rate limit must be between 1 and 10000 events per minute.");
  }
}

function validateRateLimitPruneBatchSize(value = DEFAULT_RATE_LIMIT_PRUNE_BATCH_SIZE) {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_RATE_LIMIT_PRUNE_BATCH_SIZE) {
    throw new RangeError(`rate-limit prune batch size must be between 1 and ${MAX_RATE_LIMIT_PRUNE_BATCH_SIZE}.`);
  }
  return value;
}

function validateActivityInput(input) {
  validateUuid(input.gatewayId, "gatewayId");
  validateUuid(input.connectionId, "connectionId");
  validateUuid(input.sessionId, "sessionId");
  validateUuid(input.participantId, "participantId");
  if (!["active", "idle", "focused"].includes(input.state)) {
    throw new TypeError("presence state must be active, idle, or focused.");
  }
  let cursorJson = null;
  if (input.cursor !== undefined && input.cursor !== null) {
    const cursor = input.cursor;
    if (!cursor || typeof cursor !== "object" || Array.isArray(cursor) ||
        typeof cursor.documentUri !== "string" || !cursor.documentUri.trim() ||
        cursor.documentUri.length > 2_048 ||
        !Number.isSafeInteger(cursor.line) || cursor.line < 0 ||
        !Number.isSafeInteger(cursor.character) || cursor.character < 0) {
      throw new TypeError("presence cursor must contain a document URI and non-negative line/character coordinates.");
    }
    cursorJson = JSON.stringify({
      documentUri: cursor.documentUri,
      line: cursor.line,
      character: cursor.character
    });
    if (Buffer.byteLength(cursorJson, "utf8") > 4_096) {
      throw new RangeError("presence cursor exceeds the 4096-byte limit.");
    }
  }
  return cursorJson;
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
  constructor(pool, { outboxEnabled = true } = {}) {
    if (!pool || typeof pool.connect !== "function") {
      throw new TypeError("A node-postgres compatible pool is required.");
    }
    if (typeof outboxEnabled !== "boolean") throw new TypeError("outboxEnabled must be a boolean.");
    this.pool = pool;
    this.outboxEnabled = outboxEnabled;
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

  async #appendLifecycleEvent(client, { sessionId, participantId, connectionId, change }) {
    if (!this.outboxEnabled) return;
    const aggregateId = `presence:${createHash("sha256").update(JSON.stringify([sessionId, participantId])).digest("hex")}`;
    const sequenceResult = await client.query(
      `INSERT INTO collaboration_event_aggregate_sequences (aggregate_id, last_sequence)
       VALUES ($1, 1)
       ON CONFLICT (aggregate_id)
       DO UPDATE SET last_sequence = collaboration_event_aggregate_sequences.last_sequence + 1,
                     updated_at = NOW()
       RETURNING last_sequence`,
      [aggregateId]
    );
    const sequence = Number(sequenceResult.rows[0].last_sequence);
    await client.query(
      `INSERT INTO collaboration_event_outbox
        (event_id, event_type, aggregate_id, aggregate_sequence, payload)
       VALUES ($1, 'presence.changed', $2, $3, $4::jsonb)`,
      [`presence.changed:${randomUUID()}`, aggregateId, sequence,
        JSON.stringify({ sessionId, participantId, connectionId, change })]
    );
  }

  async joinPresence(input) {
    const leaseMs = validateParticipant(input);
    const caps = validateConnectionCaps(input);
    return this.#transaction(async (client) => {
      await client.query("SELECT pg_advisory_xact_lock($1, 1)", [CONNECTION_ADMISSION_LOCK]);
      // Hold shared row locks until the lease transaction commits. Session closure
      // updates the session row and participant removal/role changes update the
      // participant row, so either those mutations win first or admission does.
      const authorization = await client.query(
        `SELECT sessions.id
         FROM collaboration_sessions AS sessions
         JOIN session_participants AS participants
           ON participants.session_id = sessions.id
         WHERE sessions.id = $1 AND sessions.status = 'active'
           AND participants.id = $2
           AND participants.display_name = $3
           AND participants.role = $4
         FOR SHARE OF sessions, participants`,
        [input.sessionId, input.participantId, input.displayName.trim(), input.role]
      );
      if (!authorization.rows[0]) throw new PresenceSessionUnavailableError();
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
      await this.#appendLifecycleEvent(client, {
        sessionId: input.sessionId, participantId: input.participantId,
        connectionId: input.connectionId, change: "joined"
      });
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
      await this.#appendLifecycleEvent(client, {
        sessionId: row.session_id, participantId: row.participant_id,
        connectionId, change: "left"
      });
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

  async setActivity(input) {
    const cursorJson = validateActivityInput(input);
    return this.#transaction(async (client) => {
      const stored = await client.query(
        `INSERT INTO collaboration_presence_activity_leases
          (gateway_id, connection_id, session_id, participant_id, state, cursor, updated_at)
         SELECT $1, $2, $3, $4, $5, $6::jsonb, clock_timestamp()
         WHERE EXISTS (
           SELECT 1 FROM collaboration_presence_leases
           WHERE gateway_id = $1 AND connection_id = $2 AND session_id = $3
             AND participant_id = $4 AND lease_expires_at > clock_timestamp()
           FOR KEY SHARE
         )
         ON CONFLICT (gateway_id, connection_id)
         DO UPDATE SET state = EXCLUDED.state, cursor = EXCLUDED.cursor,
                       updated_at = clock_timestamp()
         WHERE collaboration_presence_activity_leases.session_id = EXCLUDED.session_id
           AND collaboration_presence_activity_leases.participant_id = EXCLUDED.participant_id
         RETURNING connection_id`,
        [input.gatewayId, input.connectionId, input.sessionId, input.participantId,
          input.state, cursorJson]
      );
      if (!stored.rows[0]) return false;
      await client.query(
        "SELECT pg_notify('collaboration_presence_events', $1)",
        [presenceEvent(input.sessionId, input.participantId)]
      );
      return true;
    });
  }

  async consumeRateLimit({ sessionId, participantId, eventType, limit }) {
    validateRateLimitInput({ sessionId, participantId, eventType, limit });
    const result = await this.pool.query(
      `WITH current_window AS (
         SELECT date_trunc('minute', clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS window_started_at
       )
       INSERT INTO collaboration_realtime_rate_limit_buckets
         (session_id, participant_id, event_type, window_started_at, hit_count, expires_at)
       SELECT $1, $2, $3, current_window.window_started_at, 1,
              current_window.window_started_at + INTERVAL '2 minutes'
       FROM current_window
       ON CONFLICT (session_id, participant_id, event_type, window_started_at)
       DO UPDATE SET hit_count = collaboration_realtime_rate_limit_buckets.hit_count + 1,
                     expires_at = EXCLUDED.expires_at
       WHERE collaboration_realtime_rate_limit_buckets.hit_count < $4
       RETURNING hit_count`,
      [sessionId, participantId, eventType, limit]
    );
    return Boolean(result.rows[0]);
  }

  async pruneRateLimitBuckets({ limit = DEFAULT_RATE_LIMIT_PRUNE_BATCH_SIZE } = {}) {
    validateRateLimitPruneBatchSize(limit);
    const result = await this.pool.query(
      `WITH expired AS (
         SELECT session_id, participant_id, event_type, window_started_at
         FROM collaboration_realtime_rate_limit_buckets
         WHERE expires_at <= NOW()
         ORDER BY expires_at ASC
         LIMIT $1
         FOR UPDATE SKIP LOCKED
       ), deleted AS (
         DELETE FROM collaboration_realtime_rate_limit_buckets AS buckets
         USING expired
         WHERE buckets.session_id = expired.session_id
           AND buckets.participant_id = expired.participant_id
           AND buckets.event_type = expired.event_type
           AND buckets.window_started_at = expired.window_started_at
         RETURNING 1
       )
       SELECT COUNT(*)::int AS removed_count FROM deleted`,
      [limit]
    );
    return Number(result.rows[0]?.removed_count ?? 0);
  }

  async listActive({ sessionId }) {
    validateUuid(sessionId, "sessionId");
    const result = await this.pool.query(
      `WITH activity AS (
         SELECT DISTINCT ON (activity.participant_id)
                activity.session_id, activity.participant_id, activity.state, activity.cursor
         FROM collaboration_presence_activity_leases AS activity
         JOIN collaboration_presence_leases AS active_lease
           ON active_lease.gateway_id = activity.gateway_id
          AND active_lease.connection_id = activity.connection_id
          AND active_lease.session_id = activity.session_id
          AND active_lease.participant_id = activity.participant_id
         WHERE activity.session_id = $1 AND active_lease.lease_expires_at > clock_timestamp()
         ORDER BY activity.participant_id, activity.updated_at DESC,
                  activity.gateway_id DESC, activity.connection_id DESC
       )
       SELECT leases.participant_id, participant.display_name,
              participant.role, COUNT(*)::int AS connections,
              COALESCE(activity.state, 'active') AS state, activity.cursor
       FROM collaboration_presence_leases AS leases
       JOIN session_participants AS participant
         ON participant.session_id = leases.session_id
        AND participant.id = leases.participant_id
       LEFT JOIN activity
         ON activity.session_id = leases.session_id
        AND activity.participant_id = leases.participant_id
       WHERE leases.session_id = $1 AND leases.lease_expires_at > clock_timestamp()
       GROUP BY leases.participant_id, participant.display_name, participant.role,
                activity.state, activity.cursor
       ORDER BY leases.participant_id ASC`,
      [sessionId]
    );
    return result.rows.map((row) => ({
      participantId: row.participant_id,
      displayName: row.display_name,
      role: row.role,
      connections: Number(row.connections),
      state: row.state,
      ...(row.cursor ? { cursor: row.cursor } : {})
    }));
  }

  async expireLeases({ limit = DEFAULT_EXPIRY_BATCH_SIZE } = {}) {
    validateExpiryBatchSize(limit);
    return this.#transaction(async (client) => {
      const result = await client.query(
        `WITH candidates AS (
           SELECT gateway_id, connection_id
           FROM collaboration_presence_leases
           WHERE lease_expires_at <= clock_timestamp()
           ORDER BY lease_expires_at ASC, gateway_id ASC, connection_id ASC
           LIMIT $1
           FOR UPDATE SKIP LOCKED
         ), expired AS (
           DELETE FROM collaboration_presence_leases AS leases
           USING candidates
           WHERE leases.gateway_id = candidates.gateway_id
             AND leases.connection_id = candidates.connection_id
           RETURNING leases.session_id, leases.participant_id, leases.connection_id
         )
         SELECT session_id, participant_id, connection_id FROM expired`,
        [limit]
      );
      const changed = new Map();
      for (const row of result.rows) {
        const key = JSON.stringify([row.session_id, row.participant_id]);
        const entry = changed.get(key) ?? { sessionId: row.session_id, participantId: row.participant_id, connectionIds: [] };
        entry.connectionIds.push(row.connection_id);
        changed.set(key, entry);
      }
      for (const entry of changed.values()) {
        await this.#appendLifecycleEvent(client, {
          sessionId: entry.sessionId, participantId: entry.participantId,
          connectionId: entry.connectionIds[0], change: "expired"
        });
        await client.query(
          "SELECT pg_notify('collaboration_presence_events', $1)",
          [presenceEvent(entry.sessionId, entry.participantId)]
        );
      }
      return result.rows.length;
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
           FOR KEY SHARE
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
      // Migration 006 installs a statement-level DELETE trigger that publishes
      // the awareness removal transactionally, including FK cascade deletes.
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

  async notifyParticipantLeft({ sessionId, participantId }) {
    validateUuid(sessionId, "sessionId");
    validateUuid(participantId, "participantId");
    await this.#transaction(async (client) => {
      const removed = await client.query(
        `DELETE FROM collaboration_presence_leases
         WHERE session_id = $1 AND participant_id = $2
         RETURNING connection_id`,
        [sessionId, participantId]
      );
      if (removed.rowCount > 0) {
        await this.#appendLifecycleEvent(client, {
          sessionId, participantId, connectionId: removed.rows[0].connection_id,
          change: "participant_revoked"
        });
      }
      await client.query(
        "SELECT pg_notify('collaboration_presence_events', $1)",
        [JSON.stringify({ type: "participant.left", sessionId, participantId })]
      );
    });
    return true;
  }

  async notifySessionClosed({ sessionId }) {
    validateUuid(sessionId, "sessionId");
    await this.#transaction(async (client) => {
      const removed = await client.query(
        `DELETE FROM collaboration_presence_leases
         WHERE session_id = $1
         RETURNING participant_id, connection_id`,
        [sessionId]
      );
      const participants = new Map();
      for (const row of removed.rows) {
        if (!participants.has(row.participant_id)) participants.set(row.participant_id, row.connection_id);
      }
      for (const [participantId, connectionId] of participants) {
        await this.#appendLifecycleEvent(client, {
          sessionId, participantId, connectionId, change: "session_closed"
        });
      }
      await client.query(
        "SELECT pg_notify('collaboration_presence_events', $1)",
        [JSON.stringify({ type: "session.closed", sessionId })]
      );
    });
    return true;
  }

  async notifyParticipantRoleChange({ sessionId, participantId, role }) {
    validateUuid(sessionId, "sessionId");
    validateUuid(participantId, "participantId");
    if (!["editor", "viewer"].includes(role)) throw new TypeError("role must be editor or viewer.");
    await this.#transaction(async (client) => {
      await client.query(
        `UPDATE collaboration_presence_leases
         SET role = $3
         WHERE session_id = $1 AND participant_id = $2
           AND lease_expires_at > clock_timestamp()`,
        [sessionId, participantId, role]
      );
      await this.#appendLifecycleEvent(client, {
        sessionId, participantId, connectionId: null, change: "role_changed"
      });
      await client.query(
        "SELECT pg_notify('collaboration_presence_events', $1)",
        [JSON.stringify({ type: "permission.changed", sessionId, participantId })]
      );
    });
    return true;
  }

  async subscribe(listener, options = {}) {
    if (typeof listener !== "function") throw new TypeError("A presence event listener is required.");
    return subscribePostgresNotifications(this.pool, {
      ...options,
      channels: ["collaboration_presence_events", "collaboration_awareness_events"],
      listener: (channel, event) => {
        if (typeof event?.sessionId !== "string" || !UUID.test(event.sessionId)) return;
        if (channel === "collaboration_presence_events") {
          if (event.type === "session.closed") return listener(event);
          if (typeof event?.participantId !== "string" || !UUID.test(event.participantId)) return;
          return listener(event);
        }
        if (typeof event?.participantId !== "string" || !UUID.test(event.participantId)) return;
        if (channel === "collaboration_awareness_events") {
          if (typeof event?.documentId !== "string" || !DOCUMENT_ID.test(event.documentId) ||
              typeof event?.gatewayId !== "string" || !UUID.test(event.gatewayId)) return;
          return listener({
            type: "awareness",
            sessionId: event.sessionId,
            documentId: event.documentId,
            participantId: event.participantId,
            gatewayId: event.gatewayId
          });
        }
      }
    });
  }

  async removeGateway({ gatewayId }) {
    validateUuid(gatewayId, "gatewayId");
    return this.#transaction(async (client) => {
      // Serialize gateway teardown with admission and heartbeat so cleanup cannot
      // race a lease creation or renewal for the gateway being removed.
      await client.query("SELECT pg_advisory_xact_lock($1, 1)", [CONNECTION_ADMISSION_LOCK]);
      const result = await client.query(
        `DELETE FROM collaboration_presence_leases
         WHERE gateway_id = $1
         RETURNING session_id, participant_id, connection_id`,
        [gatewayId]
      );
      const changed = new Map();
      for (const row of result.rows) {
        const key = JSON.stringify([row.session_id, row.participant_id]);
        const entry = changed.get(key) ?? { sessionId: row.session_id, participantId: row.participant_id, connectionIds: [] };
        entry.connectionIds.push(row.connection_id);
        changed.set(key, entry);
      }
      for (const entry of changed.values()) {
        await this.#appendLifecycleEvent(client, {
          sessionId: entry.sessionId, participantId: entry.participantId,
          connectionId: entry.connectionIds[0], change: "gateway_removed"
        });
        await client.query(
          "SELECT pg_notify('collaboration_presence_events', $1)",
          [presenceEvent(entry.sessionId, entry.participantId)]
        );
      }
      return result.rowCount ?? result.rows.length;
    });
  }
}

export class InMemoryPresenceRepository {
  #leases = new Map();
  #activity = new Map();
  #rateLimitBuckets = new Map();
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

  #removeActivityForConnection(gatewayId, connectionId) {
    this.#activity.delete(JSON.stringify([gatewayId, connectionId]));
  }

  #removeAwarenessForConnection(gatewayId, connectionId) {
    for (const [key, awareness] of this.#awareness) {
      if (awareness.gatewayId !== gatewayId || awareness.connectionId !== connectionId) continue;
      this.#awareness.delete(key);
      this.#publishAwareness(awareness, awareness.documentId);
    }
  }

  async notifyParticipantLeft({ sessionId, participantId }) {
    validateUuid(sessionId, "sessionId");
    validateUuid(participantId, "participantId");
    for (const [key, lease] of this.#leases) {
      if (lease.sessionId !== sessionId || lease.participantId !== participantId) continue;
      this.#removeActivityForConnection(lease.gatewayId, lease.connectionId);
      this.#removeAwarenessForConnection(lease.gatewayId, lease.connectionId);
      this.#leases.delete(key);
    }
    this.#publish({ type: "participant.left", sessionId, participantId });
    return true;
  }

  async notifySessionClosed({ sessionId }) {
    validateUuid(sessionId, "sessionId");
    for (const [key, lease] of this.#leases) {
      if (lease.sessionId !== sessionId) continue;
      this.#removeActivityForConnection(lease.gatewayId, lease.connectionId);
      this.#removeAwarenessForConnection(lease.gatewayId, lease.connectionId);
      this.#leases.delete(key);
    }
    this.#publish({ type: "session.closed", sessionId });
    return true;
  }

  async notifyParticipantRoleChange({ sessionId, participantId, role }) {
    validateUuid(sessionId, "sessionId");
    validateUuid(participantId, "participantId");
    if (!["editor", "viewer"].includes(role)) throw new TypeError("role must be editor or viewer.");
    for (const lease of this.#leases.values()) {
      if (lease.sessionId === sessionId && lease.participantId === participantId) lease.role = role;
    }
    this.#publish({ type: "permission.changed", sessionId, participantId });
    return true;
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
    this.#removeActivityForConnection(gatewayId, connectionId);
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

  async consumeRateLimit({ sessionId, participantId, eventType, limit }) {
    validateRateLimitInput({ sessionId, participantId, eventType, limit });
    const windowStartedAt = Math.floor(Date.now() / 60_000) * 60_000;
    const key = JSON.stringify([sessionId, participantId, eventType, windowStartedAt]);
    let bucket = this.#rateLimitBuckets.get(key);
    if (!bucket) {
      bucket = { hits: 0, expiresAt: windowStartedAt + 120_000 };
      this.#rateLimitBuckets.set(key, bucket);
    }
    if (bucket.hits >= limit) return false;
    bucket.hits += 1;
    return true;
  }

  async pruneRateLimitBuckets({ limit = DEFAULT_RATE_LIMIT_PRUNE_BATCH_SIZE } = {}) {
    validateRateLimitPruneBatchSize(limit);
    const now = Date.now();
    let removed = 0;
    for (const [key, bucket] of this.#rateLimitBuckets) {
      if (removed >= limit) break;
      if (bucket.expiresAt <= now) {
        this.#rateLimitBuckets.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  async setActivity(input) {
    const cursorJson = validateActivityInput(input);
    const key = JSON.stringify([input.gatewayId, input.connectionId]);
    const lease = this.#leases.get(key);
    if (!lease || lease.sessionId !== input.sessionId || lease.participantId !== input.participantId ||
        lease.expiresAt <= Date.now()) return false;
    const latestParticipantUpdate = Math.max(0, ...[...this.#activity.values()]
      .filter((item) => item.sessionId === input.sessionId && item.participantId === input.participantId)
      .map((item) => item.updatedAt));
    this.#activity.set(key, {
      gatewayId: input.gatewayId, connectionId: input.connectionId,
      sessionId: input.sessionId, participantId: input.participantId,
      state: input.state, cursor: cursorJson ? JSON.parse(cursorJson) : null,
      updatedAt: Math.max(Date.now(), latestParticipantUpdate + 1)
    });
    this.#publish({ sessionId: input.sessionId, participantId: input.participantId });
    return true;
  }

  async listActive({ sessionId }) {
    validateUuid(sessionId, "sessionId");
    const now = Date.now();
    const participants = new Map();
    for (const [key, lease] of this.#leases) {
      if (lease.expiresAt <= now || lease.sessionId !== sessionId) continue;
      let current = participants.get(lease.participantId);
      if (!current) {
        current = {
          participantId: lease.participantId,
          displayName: lease.displayName,
          role: lease.role,
          connections: 0,
          state: "active",
          activityUpdatedAt: 0
        };
        participants.set(lease.participantId, current);
      }
      current.connections += 1;
      const activity = this.#activity.get(key);
      if (activity && activity.updatedAt > current.activityUpdatedAt) {
        current.state = activity.state;
        if (activity.cursor) current.cursor = activity.cursor;
        else delete current.cursor;
        current.activityUpdatedAt = activity.updatedAt;
      }
    }
    return [...participants.values()].map(({ activityUpdatedAt, ...item }) => item)
      .sort((a, b) => a.participantId.localeCompare(b.participantId));
  }

  async expireLeases({ limit = DEFAULT_EXPIRY_BATCH_SIZE } = {}) {
    validateExpiryBatchSize(limit);
    const now = Date.now();
    let expired = 0;
    const changed = new Map();
    for (const [key, lease] of this.#leases) {
      if (expired >= limit) break;
      if (lease.expiresAt <= now) {
        this.#removeActivityForConnection(lease.gatewayId, lease.connectionId);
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
        this.#removeActivityForConnection(lease.gatewayId, lease.connectionId);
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
