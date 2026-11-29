import {
  joinSession as addParticipant,
  leaveSession as removeParticipant,
  changeParticipantRole as updateRole
} from "../../sessions/src/index.js";

export class InMemorySessionRepository {
  #sessions = new Map();
  #accessTokens = new Map();
  #inviteTokens = new Map();

  async createSession({ session, accessTokenHash, inviteTokenHash }) {
    if (this.#sessions.has(session.id)) throw new Error("Session already exists.");
    this.#sessions.set(session.id, session);
    this.#accessTokens.set(accessTokenHash, {
      sessionId: session.id,
      participantId: session.participants[0].id
    });
    this.#inviteTokens.set(session.id, inviteTokenHash);
  }

  async getAccessIdentity(accessTokenHash) {
    const identity = this.#accessTokens.get(accessTokenHash);
    return identity ? { ...identity } : null;
  }

  async getSession(sessionId) {
    return this.#sessions.get(sessionId) ?? null;
  }

  async joinSession({ sessionId, inviteTokenHash, participant, accessTokenHash }) {
    const expected = this.#inviteTokens.get(sessionId);
    if (!expected || expected !== inviteTokenHash) return null;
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
