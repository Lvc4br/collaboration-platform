function asIso(value) {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function mapSession(row, participants) {
  if (!row) return null;
  return Object.freeze({
    id: row.id,
    status: row.status,
    createdAt: asIso(row.created_at),
    closedAt: row.closed_at ? asIso(row.closed_at) : null,
    participants: Object.freeze(participants.map((participant) => Object.freeze({
      id: participant.id,
      displayName: participant.display_name,
      role: participant.role,
      joinedAt: asIso(participant.joined_at)
    })))
  });
}

/**
 * PostgreSQL adapter for a node-postgres compatible Pool.
 * The pool is injected so this package does not force a driver or connection policy.
 */
export class PostgresSessionRepository {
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
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async createSession({ session, accessTokenHash, inviteTokenHash, inviteExpiresAt }) {
    return this.#transaction(async (client) => {
      await client.query(
        "INSERT INTO collaboration_sessions (id, status, created_at) VALUES ($1, $2, $3)",
        [session.id, session.status, session.createdAt]
      );
      const owner = session.participants[0];
      await client.query(
        `INSERT INTO session_participants
          (session_id, id, display_name, role, joined_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [session.id, owner.id, owner.displayName, owner.role, owner.joinedAt]
      );
      await client.query(
        `INSERT INTO session_access_tokens (token_hash, session_id, participant_id)
         VALUES ($1, $2, $3)`,
        [accessTokenHash, session.id, owner.id]
      );
      await client.query(
        "INSERT INTO session_invites (session_id, token_hash, expires_at) VALUES ($1, $2, COALESCE($3::timestamptz, NOW() + INTERVAL '24 hours'))",
        [session.id, inviteTokenHash, inviteExpiresAt ?? null]
      );
    });
  }

  async getAccessIdentity(accessTokenHash) {
    const result = await this.pool.query(
      "SELECT session_id, participant_id FROM session_access_tokens WHERE token_hash = $1",
      [accessTokenHash]
    );
    const row = result.rows[0];
    return row ? { sessionId: row.session_id, participantId: row.participant_id } : null;
  }

  async getSession(sessionId) {
    const sessionResult = await this.pool.query(
      "SELECT id, status, created_at, closed_at FROM collaboration_sessions WHERE id = $1",
      [sessionId]
    );
    const row = sessionResult.rows[0];
    if (!row) return null;
    const participantsResult = await this.pool.query(
      `SELECT id, display_name, role, joined_at
       FROM session_participants WHERE session_id = $1
       ORDER BY joined_at ASC, id ASC`,
      [sessionId]
    );
    return mapSession(row, participantsResult.rows);
  }

  async joinSession({ sessionId, inviteTokenHash, participant, accessTokenHash }) {
    return this.#transaction(async (client) => {
      const sessionResult = await client.query(
        "SELECT id, status FROM collaboration_sessions WHERE id = $1 FOR UPDATE",
        [sessionId]
      );
      if (!sessionResult.rows[0] || sessionResult.rows[0].status !== "active") return null;

      const inviteResult = await client.query(
        "SELECT session_id FROM session_invites WHERE session_id = $1 AND token_hash = $2 AND revoked_at IS NULL AND expires_at > clock_timestamp() FOR UPDATE",
        [sessionId, inviteTokenHash]
      );
      if (!inviteResult.rows[0]) return null;

      await client.query(
        `INSERT INTO session_participants
          (session_id, id, display_name, role, joined_at)
         VALUES ($1, $2, $3, 'viewer', $4)`,
        [sessionId, participant.id, participant.displayName, participant.joinedAt]
      );
      await client.query(
        `INSERT INTO session_access_tokens (token_hash, session_id, participant_id)
         VALUES ($1, $2, $3)`,
        [accessTokenHash, sessionId, participant.id]
      );

      const session = await this.#getSessionWithClient(client, sessionId);
      return session;
    });
  }

  async #getSessionWithClient(client, sessionId) {
    const sessionResult = await client.query(
      "SELECT id, status, created_at, closed_at FROM collaboration_sessions WHERE id = $1",
      [sessionId]
    );
    if (!sessionResult.rows[0]) return null;
    const participantsResult = await client.query(
      `SELECT id, display_name, role, joined_at
       FROM session_participants WHERE session_id = $1
       ORDER BY joined_at ASC, id ASC`,
      [sessionId]
    );
    return mapSession(sessionResult.rows[0], participantsResult.rows);
  }

  async rotateInvitation({ sessionId, actorId, inviteTokenHash, inviteExpiresAt }) {
    return this.#transaction(async (client) => {
      const sessionResult = await client.query(
        "SELECT status FROM collaboration_sessions WHERE id = $1 FOR UPDATE",
        [sessionId]
      );
      if (!sessionResult.rows[0] || sessionResult.rows[0].status !== "active") return false;

      const actorResult = await client.query(
        "SELECT role FROM session_participants WHERE session_id = $1 AND id = $2",
        [sessionId, actorId]
      );
      if (actorResult.rows[0]?.role !== "owner") {
        throw new Error("Only the session owner can rotate the invitation.");
      }

      const result = await client.query(
        "UPDATE session_invites SET token_hash = $2, expires_at = $3, revoked_at = NULL WHERE session_id = $1",
        [sessionId, inviteTokenHash, inviteExpiresAt]
      );
      return result.rowCount === 1;
    });
  }

  async revokeInvitation({ sessionId, actorId }) {
    return this.#transaction(async (client) => {
      const sessionResult = await client.query(
        "SELECT status FROM collaboration_sessions WHERE id = $1 FOR UPDATE",
        [sessionId]
      );
      if (!sessionResult.rows[0] || sessionResult.rows[0].status !== "active") return false;

      const actorResult = await client.query(
        "SELECT role FROM session_participants WHERE session_id = $1 AND id = $2",
        [sessionId, actorId]
      );
      if (actorResult.rows[0]?.role !== "owner") {
        throw new Error("Only the session owner can revoke the invitation.");
      }

      const result = await client.query(
        "UPDATE session_invites SET revoked_at = NOW() WHERE session_id = $1 AND revoked_at IS NULL",
        [sessionId]
      );
      return result.rowCount === 1;
    });
  }

  async changeParticipantRole({ sessionId, actorId, targetId, role }) {
    return this.#transaction(async (client) => {
      const sessionResult = await client.query(
        "SELECT status FROM collaboration_sessions WHERE id = $1 FOR UPDATE",
        [sessionId]
      );
      if (!sessionResult.rows[0]) return null;
      if (sessionResult.rows[0].status !== "active") throw new Error("Cannot change permissions in a closed session.");

      const actorResult = await client.query(
        "SELECT role FROM session_participants WHERE session_id = $1 AND id = $2",
        [sessionId, actorId]
      );
      if (actorResult.rows[0]?.role !== "owner") {
        throw new Error("Only the session owner can change participant roles.");
      }
      if (!["editor", "viewer"].includes(role)) throw new Error("Role must be editor or viewer.");

      const targetResult = await client.query(
        "SELECT role FROM session_participants WHERE session_id = $1 AND id = $2",
        [sessionId, targetId]
      );
      if (!targetResult.rows[0]) throw new Error("Target participant is not in this session.");
      if (targetResult.rows[0].role === "owner") throw new Error("The owner role cannot be reassigned.");

      await client.query(
        "UPDATE session_participants SET role = $3 WHERE session_id = $1 AND id = $2",
        [sessionId, targetId, role]
      );
      return this.#getSessionWithClient(client, sessionId);
    });
  }

  async leaveSession({ sessionId, participantId, accessTokenHash }) {
    return this.#transaction(async (client) => {
      const tokenResult = await client.query(
        `SELECT participant_id FROM session_access_tokens
         WHERE token_hash = $1 AND session_id = $2 FOR UPDATE`,
        [accessTokenHash, sessionId]
      );
      if (tokenResult.rows[0]?.participant_id !== participantId) return null;

      const sessionResult = await client.query(
        "SELECT status FROM collaboration_sessions WHERE id = $1 FOR UPDATE",
        [sessionId]
      );
      if (!sessionResult.rows[0]) return null;

      const participantResult = await client.query(
        "SELECT role FROM session_participants WHERE session_id = $1 AND id = $2",
        [sessionId, participantId]
      );
      if (!participantResult.rows[0]) return null;

      if (participantResult.rows[0].role === "owner") {
        await client.query(
          "UPDATE collaboration_sessions SET status = 'closed', closed_at = NOW() WHERE id = $1",
          [sessionId]
        );
        await client.query("DELETE FROM session_access_tokens WHERE session_id = $1", [sessionId]);
        await client.query("DELETE FROM session_invites WHERE session_id = $1", [sessionId]);
        await client.query("DELETE FROM session_participants WHERE session_id = $1", [sessionId]);
        return "closed";
      }

      await client.query(
        "DELETE FROM session_access_tokens WHERE token_hash = $1",
        [accessTokenHash]
      );
      await client.query(
        "DELETE FROM session_participants WHERE session_id = $1 AND id = $2",
        [sessionId, participantId]
      );
      return "active";
    });
  }
}
