import { randomUUID } from "node:crypto";
import { SessionOperationCoordinator } from "./session-operation-coordinator.js";
import {
  joinSession as addParticipant,
  leaveSession as removeParticipant,
  changeParticipantRole as updateRole
} from "../../sessions/src/index.js";

const DEFAULT_ACCESS_LIFETIME_MS = 10 * 60 * 1000;
const DEFAULT_REFRESH_IDLE_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_REFRESH_ABSOLUTE_LIFETIME_MS = 90 * 24 * 60 * 60 * 1000;

export class InMemorySessionRepository {
  #sessions = new Map();
  #accessTokens = new Map();
  #inviteTokens = new Map();
  #credentialFamilies = new Map();
  #refreshTokens = new Map();
  #now;
  #operationCoordinator;

  constructor({ now = () => Date.now(), operationCoordinator = new SessionOperationCoordinator() } = {}) {
    if (typeof now !== "function") throw new TypeError("now must be a function.");
    if (!operationCoordinator || typeof operationCoordinator.run !== "function") {
      throw new TypeError("operationCoordinator must provide run(sessionId, operation).");
    }
    this.#now = now;
    this.#operationCoordinator = operationCoordinator;
  }

  #createCredentialFamily({
    sessionId, participantId, accessTokenHash, refreshTokenHash, familyId = randomUUID(),
    accessLifetimeMs = DEFAULT_ACCESS_LIFETIME_MS,
    refreshIdleLifetimeMs = DEFAULT_REFRESH_IDLE_LIFETIME_MS,
    refreshAbsoluteLifetimeMs = DEFAULT_REFRESH_ABSOLUTE_LIFETIME_MS
  }) {
    for (const [name, value] of Object.entries({ accessLifetimeMs, refreshIdleLifetimeMs, refreshAbsoluteLifetimeMs })) {
      if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`${name} must be a positive safe integer.`);
    }
    if (refreshIdleLifetimeMs > refreshAbsoluteLifetimeMs) {
      throw new RangeError("Refresh inactivity lifetime cannot exceed absolute lifetime.");
    }
    const now = this.#now();
    const absoluteExpiresAt = now + refreshAbsoluteLifetimeMs;
    const inactivityExpiresAt = Math.min(now + refreshIdleLifetimeMs, absoluteExpiresAt);
    const accessExpiresAt = Math.min(now + accessLifetimeMs, absoluteExpiresAt);
    const family = {
      id: familyId, sessionId, participantId, generation: 0,
      createdAt: now, lastRotatedAt: now,
      inactivityExpiresAt, absoluteExpiresAt,
      revokedAt: null, revocationReason: null
    };
    this.#credentialFamilies.set(familyId, family);
    this.#accessTokens.set(accessTokenHash, {
      sessionId, participantId, familyId, generation: 0, expiresAt: accessExpiresAt
    });
    if (refreshTokenHash) {
      this.#refreshTokens.set(refreshTokenHash, {
        familyId, generation: 0, createdAt: now,
        consumedAt: null, consumedByOperationId: null
      });
    }
    return {
      accessExpiresAt: new Date(accessExpiresAt).toISOString(),
      refreshExpiresAt: new Date(inactivityExpiresAt).toISOString(),
      refreshAbsoluteExpiresAt: new Date(absoluteExpiresAt).toISOString()
    };
  }

  #removeAccessTokensForFamily(familyId) {
    for (const [hash, token] of this.#accessTokens) {
      if (token.familyId === familyId) this.#accessTokens.delete(hash);
    }
  }

  #deleteCredentialFamily(familyId) {
    this.#credentialFamilies.delete(familyId);
    this.#removeAccessTokensForFamily(familyId);
    for (const [hash, token] of this.#refreshTokens) {
      if (token.familyId === familyId) this.#refreshTokens.delete(hash);
    }
  }

  #revokeCredentialFamily(family, reason) {
    family.revokedAt = this.#now();
    family.revocationReason = reason;
    this.#removeAccessTokensForFamily(family.id);
  }

  async createSession({
    session, accessTokenHash, refreshTokenHash, familyId,
    accessLifetimeMs, refreshIdleLifetimeMs, refreshAbsoluteLifetimeMs,
    inviteTokenHash, inviteExpiresAt
  }) {
    if (this.#sessions.has(session.id)) throw new Error("Session already exists.");
    const inviteExpiry = inviteExpiresAt === undefined
      ? this.#now() + 24 * 60 * 60 * 1000
      : Date.parse(inviteExpiresAt);
    if (!Number.isFinite(inviteExpiry) || inviteExpiry <= this.#now()) {
      throw new RangeError("Invitation expiry must be a future timestamp.");
    }
    const owner = session.participants[0];
    const credentials = this.#createCredentialFamily({
      sessionId: session.id, participantId: owner.id, accessTokenHash,
      refreshTokenHash, familyId, accessLifetimeMs, refreshIdleLifetimeMs, refreshAbsoluteLifetimeMs
    });
    this.#sessions.set(session.id, session);
    this.#inviteTokens.set(session.id, {
      hash: inviteTokenHash, expiresAt: inviteExpiry, revokedAt: null
    });
    return credentials;
  }

  async getAccessIdentity(accessTokenHash) {
    const token = this.#accessTokens.get(accessTokenHash);
    if (!token || token.expiresAt <= this.#now()) return null;
    const family = this.#credentialFamilies.get(token.familyId);
    if (!family || family.revokedAt !== null ||
        family.inactivityExpiresAt <= this.#now() ||
        family.absoluteExpiresAt <= this.#now() ||
        family.generation !== token.generation) return null;
    return { sessionId: token.sessionId, participantId: token.participantId };
  }

  async getSession(sessionId) {
    return this.#sessions.get(sessionId) ?? null;
  }

  async joinSession({
    sessionId, inviteTokenHash, participant, accessTokenHash, refreshTokenHash,
    familyId, accessLifetimeMs, refreshIdleLifetimeMs, refreshAbsoluteLifetimeMs
  }) {
    return this.#operationCoordinator.run(sessionId, async () => {
      const invitation = this.#inviteTokens.get(sessionId);
      if (!invitation || invitation.hash !== inviteTokenHash ||
          invitation.revokedAt !== null || invitation.expiresAt <= this.#now()) return null;
      const session = this.#sessions.get(sessionId);
      if (!session || session.status !== "active") return null;

      const updated = addParticipant(session, {
        participantId: participant.id,
        displayName: participant.displayName
      }, participant.joinedAt);
      const credentials = this.#createCredentialFamily({
        sessionId, participantId: participant.id, accessTokenHash,
        refreshTokenHash, familyId, accessLifetimeMs, refreshIdleLifetimeMs, refreshAbsoluteLifetimeMs
      });
      this.#sessions.set(sessionId, updated);
      return { session: updated, credentials };
    });
  }

  async rotateRefreshToken({
    refreshTokenHash, operationId, accessTokenHash, nextRefreshTokenHash,
    accessLifetimeMs = DEFAULT_ACCESS_LIFETIME_MS,
    refreshIdleLifetimeMs = DEFAULT_REFRESH_IDLE_LIFETIME_MS
  }) {

    const candidate = this.#refreshTokens.get(refreshTokenHash);
    const candidateFamily = candidate && this.#credentialFamilies.get(candidate.familyId);
    if (!candidateFamily) return { status: "invalid" };
    return this.#operationCoordinator.run(candidateFamily.sessionId, async () => {
      const token = this.#refreshTokens.get(refreshTokenHash);
      if (!token) return { status: "invalid" };
      const family = this.#credentialFamilies.get(token.familyId);
      if (!family) return { status: "invalid" };

      if (token.consumedAt !== null) {
        if (token.consumedByOperationId === operationId) return { status: "already_rotated" };
        this.#revokeCredentialFamily(family, "refresh_reuse");
        return { status: "reuse_detected" };
      }
      const now = this.#now();
      if (family.revokedAt !== null || family.inactivityExpiresAt <= now || family.absoluteExpiresAt <= now) {
        this.#revokeCredentialFamily(family, "expired");
        return { status: "expired" };
      }
      if (token.generation !== family.generation) {
        this.#revokeCredentialFamily(family, "refresh_reuse");
        return { status: "reuse_detected" };
      }

      token.consumedAt = now;
      token.consumedByOperationId = operationId;
      family.generation += 1;
      family.lastRotatedAt = now;
      family.inactivityExpiresAt = Math.min(now + refreshIdleLifetimeMs, family.absoluteExpiresAt);
      this.#removeAccessTokensForFamily(family.id);
      const accessExpiresAt = Math.min(now + accessLifetimeMs, family.absoluteExpiresAt);
      this.#accessTokens.set(accessTokenHash, {
        sessionId: family.sessionId, participantId: family.participantId,
        familyId: family.id, generation: family.generation, expiresAt: accessExpiresAt
      });
      this.#refreshTokens.set(nextRefreshTokenHash, {
        familyId: family.id, generation: family.generation, createdAt: now,
        consumedAt: null, consumedByOperationId: null
      });
      return {
        status: "rotated",
        credentials: {
          accessExpiresAt: new Date(accessExpiresAt).toISOString(),
          refreshExpiresAt: new Date(family.inactivityExpiresAt).toISOString(),
          refreshAbsoluteExpiresAt: new Date(family.absoluteExpiresAt).toISOString()
        }
      };
    });
  }

  async rotateInvitation({ sessionId, actorId, inviteTokenHash, inviteExpiresAt }) {

    return this.#operationCoordinator.run(sessionId, async () => {
      const session = this.#sessions.get(sessionId);
      if (!session || session.status !== "active") return false;
      if (session.participants.find((item) => item.id === actorId)?.role !== "owner") {
        throw new Error("Only the session owner can rotate the invitation.");
      }
      const expiresAt = Date.parse(inviteExpiresAt);
      if (!Number.isFinite(expiresAt) || expiresAt <= this.#now()) {
        throw new RangeError("Invitation expiry must be a future timestamp.");
      }
      this.#inviteTokens.set(sessionId, { hash: inviteTokenHash, expiresAt, revokedAt: null });
      return true;
    });
  }

  async revokeInvitation({ sessionId, actorId }) {

    return this.#operationCoordinator.run(sessionId, async () => {
      const session = this.#sessions.get(sessionId);
      if (!session || session.status !== "active") return false;
      if (session.participants.find((item) => item.id === actorId)?.role !== "owner") {
        throw new Error("Only the session owner can revoke the invitation.");
      }
      const invitation = this.#inviteTokens.get(sessionId);
      if (!invitation || invitation.revokedAt !== null) return false;
      invitation.revokedAt = this.#now();
      return true;
    });
  }

  async changeParticipantRole({ sessionId, actorId, targetId, role }) {
    return this.#operationCoordinator.run(sessionId, async () => {
      const session = this.#sessions.get(sessionId);
      if (!session) return null;
      const updated = updateRole(session, actorId, targetId, role);
      this.#sessions.set(sessionId, updated);
      return updated;
    });
  }

  async leaveSession({ sessionId, participantId, accessTokenHash }) {
    return this.#operationCoordinator.run(sessionId, async () => {
      const token = this.#accessTokens.get(accessTokenHash);
      if (!token || token.sessionId !== sessionId || token.participantId !== participantId) return null;
      const session = this.#sessions.get(sessionId);
      if (!session) return null;

      const updated = removeParticipant(session, participantId);
      this.#sessions.set(sessionId, updated);
      this.#deleteCredentialFamily(token.familyId);

      if (updated.status === "closed") {
        this.#inviteTokens.delete(sessionId);
        for (const [familyId, family] of this.#credentialFamilies) {
          if (family.sessionId === sessionId) this.#deleteCredentialFamily(familyId);
        }
        for (const [hash, access] of this.#accessTokens) {
          if (access.sessionId === sessionId) this.#accessTokens.delete(hash);
        }
      }
      return updated.status;
    });
  }
}
