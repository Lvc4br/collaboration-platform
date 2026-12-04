function applyParticipantRoles(currentParticipants, sessionParticipants) {
  const updated = new Map(currentParticipants);
  for (const participant of sessionParticipants ?? []) {
    const participantId = participant.participantId ?? participant.id;
    const current = updated.get(participantId);
    if (!current || !["owner", "editor", "viewer"].includes(participant.role)) continue;
    updated.set(participantId, { ...current, role: participant.role });
  }
  return updated;
}

module.exports = { applyParticipantRoles };
