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
    let released = false;
    const release = (error) => {
      if (released) return;
      released = true;
      client.release(error);
    };
    try {
      await client.query("BEGIN");
      const result = await operation(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        // A client whose transaction state cannot be reset must not return to
        // the pool as if it were healthy. Preserve both failures for diagnosis.
        release(rollbackError);
        throw new AggregateError([error, rollbackError], "PostgreSQL transaction failed and rollback could not restore the connection.", {
          cause: error
        });
      }
      throw error;
    } finally {
      release();
    }
  }

  async createSession({
    session, accessTokenHash, refreshTokenHash, familyId,
    accessLifetimeMs = 10 * 60 * 1000,
    refreshIdleLifetimeMs = 30 * 24 * 60 * 60 * 1000,
    refreshAbsoluteLifetimeMs = 90 * 24 * 60 * 60 * 1000,
    inviteTokenHash, inviteExpiresAt
  }) {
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
      const family = await client.query(
        `INSERT INTO session_credential_families
          (id, session_id, participant_id, inactivity_expires_at, absolute_expires_at)
         VALUES ($1, $2, $3,
           clock_timestamp() + ($4 * INTERVAL '1 millisecond'),
           clock_timestamp() + ($5 * INTERVAL '1 millisecond'))
         RETURNING inactivity_expires_at, absolute_expires_at`,
        [familyId, session.id, owner.id, refreshIdleLifetimeMs, refreshAbsoluteLifetimeMs]
      );
      const access = await client.query(
        `INSERT INTO session_access_tokens
          (token_hash, session_id, participant_id, family_id, expires_at, generation)
         VALUES ($1, $2, $3, $4,
           LEAST(clock_timestamp() + ($5 * INTERVAL '1 millisecond'), $6), 0)
         RETURNING expires_at`,
        [accessTokenHash, session.id, owner.id, familyId, accessLifetimeMs, family.rows[0].absolute_expires_at]
      );
      await client.query(
        "INSERT INTO session_refresh_tokens (token_hash, family_id, generation) VALUES ($1, $2, 0)",
        [refreshTokenHash, familyId]
      );
      await client.query(
        "INSERT INTO session_invites (session_id, token_hash, expires_at) VALUES ($1, $2, $3)",
        [session.id, inviteTokenHash, inviteExpiresAt]
      );
      return {
        accessExpiresAt: asIso(access.rows[0].expires_at),
        refreshExpiresAt: asIso(family.rows[0].inactivity_expires_at),
        refreshAbsoluteExpiresAt: asIso(family.rows[0].absolute_expires_at)
      };
    });
  }

  async getAccessIdentity(accessTokenHash) {
    const result = await this.pool.query(
      `SELECT access.session_id, access.participant_id
       FROM session_access_tokens AS access
       JOIN session_credential_families AS family ON family.id = access.family_id
       WHERE access.token_hash = $1
         AND access.expires_at > clock_timestamp()
         AND access.generation = family.generation
         AND family.revoked_at IS NULL
         AND family.inactivity_expires_at > clock_timestamp()
         AND family.absolute_expires_at > clock_timestamp()`,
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

  async joinSession({
    sessionId, inviteTokenHash, participant, accessTokenHash, refreshTokenHash, familyId,
    accessLifetimeMs = 10 * 60 * 1000,
    refreshIdleLifetimeMs = 30 * 24 * 60 * 60 * 1000,
    refreshAbsoluteLifetimeMs = 90 * 24 * 60 * 60 * 1000
  }) {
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
      const family = await client.query(
        `INSERT INTO session_credential_families
          (id, session_id, participant_id, inactivity_expires_at, absolute_expires_at)
         VALUES ($1, $2, $3,
           clock_timestamp() + ($4 * INTERVAL '1 millisecond'),
           clock_timestamp() + ($5 * INTERVAL '1 millisecond'))
         RETURNING inactivity_expires_at, absolute_expires_at`,
        [familyId, sessionId, participant.id, refreshIdleLifetimeMs, refreshAbsoluteLifetimeMs]
      );
      const access = await client.query(
        `INSERT INTO session_access_tokens
          (token_hash, session_id, participant_id, family_id, expires_at, generation)
         VALUES ($1, $2, $3, $4,
           LEAST(clock_timestamp() + ($5 * INTERVAL '1 millisecond'), $6), 0)
         RETURNING expires_at`,
        [accessTokenHash, sessionId, participant.id, familyId, accessLifetimeMs, family.rows[0].absolute_expires_at]
      );
      await client.query(
        "INSERT INTO session_refresh_tokens (token_hash, family_id, generation) VALUES ($1, $2, 0)",
        [refreshTokenHash, familyId]
      );

      const updatedSession = await this.#getSessionWithClient(client, sessionId);
      return {
        session: updatedSession,
        credentials: {
          accessExpiresAt: asIso(access.rows[0].expires_at),
          refreshExpiresAt: asIso(family.rows[0].inactivity_expires_at),
          refreshAbsoluteExpiresAt: asIso(family.rows[0].absolute_expires_at)
        }
      };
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

  async rotateRefreshToken({
    refreshTokenHash, operationId, accessTokenHash, nextRefreshTokenHash,
    accessLifetimeMs = 10 * 60 * 1000,
    refreshIdleLifetimeMs = 30 * 24 * 60 * 60 * 1000
  }) {
    return this.#transaction(async (client) => {
      const tokenResult = await client.query(
        `SELECT family_id, generation, consumed_at, consumed_by_operation_id
         FROM session_refresh_tokens WHERE token_hash = $1 FOR UPDATE`,
        [refreshTokenHash]
      );
      const token = tokenResult.rows[0];
      if (!token) return { status: "invalid" };

      const familyResult = await client.query(
        `SELECT id, session_id, participant_id, generation, inactivity_expires_at,
                absolute_expires_at, revoked_at
         FROM session_credential_families WHERE id = $1 FOR UPDATE`,
        [token.family_id]
      );
      const family = familyResult.rows[0];
      if (!family) return { status: "invalid" };

      if (token.consumed_at) {
        if (token.consumed_by_operation_id === operationId) return { status: "already_rotated" };
        await client.query(
          "UPDATE session_credential_families SET revoked_at = clock_timestamp(), revocation_reason = 'refresh_reuse' WHERE id = $1 AND revoked_at IS NULL",
          [family.id]
        );
        await client.query("DELETE FROM session_access_tokens WHERE family_id = $1", [family.id]);
        return { status: "reuse_detected" };
      }

      const expiry = await client.query(
        `SELECT ($1::timestamptz <= clock_timestamp()) OR
                ($2::timestamptz <= clock_timestamp()) AS expired`,
        [family.inactivity_expires_at, family.absolute_expires_at]
      );
      if (family.revoked_at || expiry.rows[0].expired) {
        await client.query(
          "UPDATE session_credential_families SET revoked_at = COALESCE(revoked_at, clock_timestamp()), revocation_reason = COALESCE(revocation_reason, 'expired') WHERE id = $1",
          [family.id]
        );
        await client.query("DELETE FROM session_access_tokens WHERE family_id = $1", [family.id]);
        return { status: "expired" };
      }

      if (Number(token.generation) !== Number(family.generation)) {
        await client.query(
          "UPDATE session_credential_families SET revoked_at = clock_timestamp(), revocation_reason = 'refresh_reuse' WHERE id = $1",
          [family.id]
        );
        await client.query("DELETE FROM session_access_tokens WHERE family_id = $1", [family.id]);
        return { status: "reuse_detected" };
      }

      const nextGeneration = Number(family.generation) + 1;
      await client.query(
        "UPDATE session_refresh_tokens SET consumed_at = clock_timestamp(), consumed_by_operation_id = $2 WHERE token_hash = $1",
        [refreshTokenHash, operationId]
      );
      const updatedFamily = await client.query(
        `UPDATE session_credential_families
         SET generation = $2,
             last_rotated_at = clock_timestamp(),
             inactivity_expires_at = LEAST(
               clock_timestamp() + ($3 * INTERVAL '1 millisecond'),
               absolute_expires_at
             )
         WHERE id = $1
         RETURNING inactivity_expires_at, absolute_expires_at`,
        [family.id, nextGeneration, refreshIdleLifetimeMs]
      );
      await client.query("DELETE FROM session_access_tokens WHERE family_id = $1", [family.id]);
      const access = await client.query(
        `INSERT INTO session_access_tokens
          (token_hash, session_id, participant_id, family_id, expires_at, generation)
         VALUES ($1, $2, $3, $4,
           LEAST(clock_timestamp() + ($5 * INTERVAL '1 millisecond'), $6), $7)
         RETURNING expires_at`,
        [accessTokenHash, family.session_id, family.participant_id, family.id,
          accessLifetimeMs, updatedFamily.rows[0].absolute_expires_at, nextGeneration]
      );
      await client.query(
        "INSERT INTO session_refresh_tokens (token_hash, family_id, generation) VALUES ($1, $2, $3)",
        [nextRefreshTokenHash, family.id, nextGeneration]
      );
      return {
        status: "rotated",
        credentials: {
          accessExpiresAt: asIso(access.rows[0].expires_at),
          refreshExpiresAt: asIso(updatedFamily.rows[0].inactivity_expires_at),
          refreshAbsoluteExpiresAt: asIso(updatedFamily.rows[0].absolute_expires_at)
        }
      };
    });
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
