import {
  joinSession as addParticipant,
  leaveSession as removeParticipant,
  changeParticipantRole as updateRole
} from "../../sessions/src/index.js";

export class InMemorySessionRepository {
  #sessions = new Map();
  #accessTokens = new Map();
  #inviteTokens = new Map();
  #now;

  constructor({ now = () => Date.now() } = {}) {
    if (typeof now !== "function") throw new TypeError("now must be a function.");
    this.#now = now;
  }

  async createSession({ session, accessTokenHash, inviteTokenHash, inviteExpiresAt }) {
    if (this.#sessions.has(session.id)) throw new Error("Session already exists.");
    const expiresAt = inviteExpiresAt === undefined
      ? this.#now() + 24 * 60 * 60 * 1000
      : Date.parse(inviteExpiresAt);
    if (!Number.isFinite(expiresAt) || expiresAt <= this.#now()) {
      throw new RangeError("Invitation expiry must be a future timestamp.");
    }
    this.#sessions.set(session.id, session);
    this.#accessTokens.set(accessTokenHash, {
      sessionId: session.id,
      participantId: session.participants[0].id
    });
    this.#inviteTokens.set(session.id, {
      hash: inviteTokenHash,
      expiresAt,
      revokedAt: null
    });
  }

  async getAccessIdentity(accessTokenHash) {
    const identity = this.#accessTokens.get(accessTokenHash);
    return identity ? { ...identity } : null;
  }

  async getSession(sessionId) {
    return this.#sessions.get(sessionId) ?? null;
  }

  async joinSession({ sessionId, inviteTokenHash, participant, accessTokenHash }) {
    const invitation = this.#inviteTokens.get(sessionId);
    if (!invitation || invitation.hash !== inviteTokenHash ||
        invitation.revokedAt !== null || invitation.expiresAt <= this.#now()) return null;
    const session = this.#sessions.get(sessionId);
    if (!session || session.status !== "active") return null;

    const updated = addParticipant(session, {
      participantId: participant.id,
      displayName: participant.displayName
    }, participant.joinedAt);
    this.#sessions.set(sessionId, updated);
    this.#accessTokens.set(accessTokenHash, {
      sessionId,
      participantId: participant.id
    });
    return updated;
  }

  async rotateInvitation({ sessionId, actorId, inviteTokenHash, inviteExpiresAt }) {
    const session = this.#sessions.get(sessionId);
    if (!session || session.status !== "active") return false;
    if (session.participants.find((item) => item.id === actorId)?.role !== "owner") {
      throw new Error("Only the session owner can rotate the invitation.");
    }
    const expiresAt = Date.parse(inviteExpiresAt);
    if (!Number.isFinite(expiresAt) || expiresAt <= this.#now()) {
      throw new RangeError("Invitation expiry must be a future timestamp.");
    }
    this.#inviteTokens.set(sessionId, {
      hash: inviteTokenHash,
      expiresAt,
      revokedAt: null
    });
    return true;
  }

  async revokeInvitation({ sessionId, actorId }) {
    const session = this.#sessions.get(sessionId);
    if (!session || session.status !== "active") return false;
    if (session.participants.find((item) => item.id === actorId)?.role !== "owner") {
      throw new Error("Only the session owner can revoke the invitation.");
    }
    const invitation = this.#inviteTokens.get(sessionId);
    if (!invitation || invitation.revokedAt !== null) return false;
    invitation.revokedAt = this.#now();
    return true;
  }

  async changeParticipantRole({ sessionId, actorId, targetId, role }) {
    const session = this.#sessions.get(sessionId);
    if (!session) return null;
    const updated = updateRole(session, actorId, targetId, role);
    this.#sessions.set(sessionId, updated);
    return updated;
  }

  async leaveSession({ sessionId, participantId, accessTokenHash }) {
    const identity = this.#accessTokens.get(accessTokenHash);
    if (!identity || identity.sessionId !== sessionId || identity.participantId !== participantId) {
      return null;
    }
    const session = this.#sessions.get(sessionId);
    if (!session) return null;

    const updated = removeParticipant(session, participantId);
    this.#sessions.set(sessionId, updated);
    this.#accessTokens.delete(accessTokenHash);

    if (updated.status === "closed") {
      this.#inviteTokens.delete(sessionId);
      for (const [hash, token] of this.#accessTokens) {
        if (token.sessionId === sessionId) this.#accessTokens.delete(hash);
      }
    }
    return updated.status;
  }
}
