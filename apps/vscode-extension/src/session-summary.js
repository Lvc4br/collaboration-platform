function summarizeSessionParticipants(participants = []) {
  const summary = {
    participants: 0,
    connections: 0,
    owners: 0,
    editors: 0,
    viewers: 0,
    focused: 0,
    idle: 0,
    active: 0
  };

  for (const participant of participants) {
    if (!participant || typeof participant !== "object" ||
        typeof participant.participantId !== "string" || !participant.participantId) continue;
    summary.participants += 1;
    const connections = Number.isSafeInteger(participant.connections) && participant.connections > 0
      ? participant.connections : 1;
    summary.connections += connections;

    if (participant.role === "owner") summary.owners += 1;
    else if (participant.role === "editor") summary.editors += 1;
    else if (participant.role === "viewer") summary.viewers += 1;

    if (participant.state === "idle") summary.idle += 1;
    else if (participant.state === "focused") summary.focused += 1;
    else summary.active += 1;
  }

  return summary;
}

module.exports = { summarizeSessionParticipants };
