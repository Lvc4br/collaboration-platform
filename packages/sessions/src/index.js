const ROLE_RANK = Object.freeze({ viewer: 1, editor: 2, owner: 3 });

const fail = (message) => {
  throw new Error(message);
};

const assertId = (value, field) => {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > 128) {
    fail(`${field} must be a non-empty string of at most 128 characters.`);
  }
};

export function createSession({ id, ownerId, ownerDisplayName, createdAt = new Date().toISOString() }) {
  assertId(id, "id");
  assertId(ownerId, "ownerId");
  if (typeof ownerDisplayName !== "string" || !ownerDisplayName.trim() || ownerDisplayName.length > 80) {
    fail("ownerDisplayName must contain 1 to 80 characters.");
  }
  if (Number.isNaN(Date.parse(createdAt))) fail("createdAt must be a valid date.");

  return Object.freeze({
    id,
    status: "active",
    createdAt,
    closedAt: null,
    participants: Object.freeze([Object.freeze({
      id: ownerId,
      displayName: ownerDisplayName.trim(),
      role: "owner",
      joinedAt: createdAt
    })])
  });
}

export function joinSession(session, { participantId, displayName }, joinedAt = new Date().toISOString()) {
  if (session.status !== "active") fail("Cannot join a closed session.");
  assertId(participantId, "participantId");
  if (typeof displayName !== "string" || !displayName.trim() || displayName.length > 80) {
    fail("displayName must contain 1 to 80 characters.");
  }
  if (session.participants.some((p) => p.id === participantId)) {
    fail("Participant is already in this session.");
  }

  const participant = Object.freeze({
    id: participantId,
    displayName: displayName.trim(),
    role: "viewer",
    joinedAt
  });
  return Object.freeze({
    ...session,
    participants: Object.freeze([...session.participants, participant])
  });
}

export function leaveSession(session, participantId, leftAt = new Date().toISOString()) {
  assertId(participantId, "participantId");
  const participant = session.participants.find((p) => p.id === participantId);
  if (!participant) fail("Participant is not in this session.");

  if (participant.role === "owner") {
    return Object.freeze({
      ...session,
      status: "closed",
      closedAt: leftAt,
      participants: Object.freeze([])
    });
  }

  return Object.freeze({
    ...session,
    participants: Object.freeze(session.participants.filter((p) => p.id !== participantId))
  });
}

export function changeParticipantRole(session, actorId, targetId, role) {
  if (session.status !== "active") fail("Cannot change permissions in a closed session.");
  const actor = session.participants.find((p) => p.id === actorId);
  if (!actor || actor.role !== "owner") fail("Only the session owner can change participant roles.");
  if (!["editor", "viewer"].includes(role)) fail("Role must be editor or viewer.");

  const target = session.participants.find((p) => p.id === targetId);
  if (!target) fail("Target participant is not in this session.");
  if (target.role === "owner") fail("The owner role cannot be reassigned.");

  return Object.freeze({
    ...session,
    participants: Object.freeze(session.participants.map((p) =>
      p.id === targetId ? Object.freeze({ ...p, role }) : p
    ))
  });
}

export function canPerform(session, participantId, action) {
  if (session.status !== "active") return false;
  const participant = session.participants.find((p) => p.id === participantId);
  if (!participant) return false;

  const requiredRank = {
    "session.read": ROLE_RANK.viewer,
    "document.read": ROLE_RANK.viewer,
    "presence.publish": ROLE_RANK.viewer,
    "document.write": ROLE_RANK.editor,
    "participant.manage": ROLE_RANK.owner,
    "session.close": ROLE_RANK.owner
  }[action];

  if (requiredRank === undefined) return false;
  return ROLE_RANK[participant.role] >= requiredRank;
}
