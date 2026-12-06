import test from "node:test";
import assert from "node:assert/strict";
import sessionSummary from "../src/session-summary.js";

const { summarizeSessionParticipants } = sessionSummary;

test("session summary counts participants, roles, activity, and concurrent connections", () => {
  assert.deepEqual(summarizeSessionParticipants([
    { participantId: "owner", role: "owner", state: "focused", connections: 2 },
    { participantId: "editor", role: "editor", state: "idle" },
    { participantId: "viewer", role: "viewer", state: "active", connections: 3 }
  ]), {
    participants: 3,
    connections: 6,
    owners: 1,
    editors: 1,
    viewers: 1,
    focused: 1,
    idle: 1,
    active: 1
  });
});

test("session summary handles empty and malformed participant metadata safely", () => {
  assert.deepEqual(summarizeSessionParticipants(), {
    participants: 0, connections: 0, owners: 0, editors: 0, viewers: 0,
    focused: 0, idle: 0, active: 0
  });
  assert.equal(summarizeSessionParticipants([
    null, {}, { participantId: "unknown-role", role: "administrator", connections: -4, state: "unknown" }
  ]).connections, 1);
});
