import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { LocalAgentClient } from "../apps/vscode-extension/src/local-agent-client.js";

const agentPath = fileURLToPath(new URL("../apps/vscode-extension/agent/agent.js", import.meta.url));

function createGrant(overrides = {}) {
  return {
    id: "123e4567-e89b-42d3-a456-426614174000",
    sessionId: "session-1",
    hostParticipantId: "host-1",
    granteeParticipantId: "editor-1",
    capability: "terminal.session",
    resourceId: "terminal-1",
    actions: ["start", "input", "readOutput"],
    status: "active",
    expiresAt: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
    ...overrides
  };
}

test("local agent starts over inherited IPC and completes a session-bound handshake", async () => {
  const agent = new LocalAgentClient({ agentPath });
  try {
    const ready = await agent.start({ sessionId: "session-1", hostParticipantId: "host-1" });
    assert.equal(agent.ready, true);
    assert.equal(ready.sessionId, "session-1");
    assert.equal(ready.hostParticipantId, "host-1");
    assert.equal(ready.agentVersion, "0.1.0");
    assert.ok((await agent.ping()).type === "agent.pong");
  } finally {
    await agent.shutdown();
  }
  assert.equal(agent.ready, false);
});

test("local agent registers only scoped grants and checks every requested action", async () => {
  const agent = new LocalAgentClient({ agentPath });
  try {
    await agent.start({ sessionId: "session-1", hostParticipantId: "host-1" });
    const grant = createGrant();
    await agent.registerGrant(grant);
    const authorized = await agent.authorize({
      grantId: grant.id,
      participantId: "editor-1",
      capability: "terminal.session",
      resourceId: "terminal-1",
      action: "input"
    });
    assert.equal(authorized.type, "agent.authorized");

    await assert.rejects(agent.authorize({
      grantId: grant.id,
      participantId: "editor-2",
      capability: "terminal.session",
      resourceId: "terminal-1",
      action: "input"
    }), (error) => error.code === "GRANT_DENIED");

    await assert.rejects(agent.authorize({
      grantId: grant.id,
      participantId: "editor-1",
      capability: "terminal.session",
      resourceId: "terminal-1",
      action: "terminate"
    }), (error) => error.code === "GRANT_DENIED");
  } finally {
    await agent.shutdown();
  }
});

test("local agent rejects invalid, expired, cross-session, and wrong-host grants", async () => {
  const agent = new LocalAgentClient({ agentPath });
  try {
    await agent.start({ sessionId: "session-1", hostParticipantId: "host-1" });
    await assert.rejects(agent.registerGrant(createGrant({
      expiresAt: new Date(Date.now() - 1_000).toISOString()
    })), (error) => error.code === "INVALID_GRANT");
    await assert.rejects(agent.registerGrant(createGrant({
      sessionId: "session-2"
    })), /active grant for this local host and session/);
    await assert.rejects(agent.registerGrant(createGrant({
      hostParticipantId: "host-2"
    })), /active grant for this local host and session/);
  } finally {
    await agent.shutdown();
  }
});

test("local agent revocation and emergency stop fail closed", async () => {
  const agent = new LocalAgentClient({ agentPath });
  try {
    await agent.start({ sessionId: "session-1", hostParticipantId: "host-1" });
    const grant = createGrant();
    await agent.registerGrant(grant);
    await agent.revokeGrant(grant.id);
    await assert.rejects(agent.authorize({
      grantId: grant.id,
      participantId: "editor-1",
      capability: "terminal.session",
      resourceId: "terminal-1",
      action: "input"
    }), (error) => error.code === "GRANT_DENIED");

    const second = createGrant({ id: "223e4567-e89b-42d3-a456-426614174000" });
    await agent.registerGrant(second);
    await agent.emergencyStop();
    await assert.rejects(agent.authorize({
      grantId: second.id,
      participantId: "editor-1",
      capability: "terminal.session",
      resourceId: "terminal-1",
      action: "input"
    }), (error) => error.code === "EMERGENCY_STOP");
    await assert.rejects(agent.registerGrant(createGrant({
      id: "323e4567-e89b-42d3-a456-426614174000"
    })), (error) => error.code === "EMERGENCY_STOP");

    await assert.rejects(agent.resetEmergencyStop({ locallyApproved: false }), /local host confirmation/);
    await agent.resetEmergencyStop({ locallyApproved: true });
    const third = createGrant({ id: "423e4567-e89b-42d3-a456-426614174000" });
    await agent.registerGrant(third);
    assert.equal((await agent.authorize({
      grantId: third.id,
      participantId: "editor-1",
      capability: "terminal.session",
      resourceId: "terminal-1",
      action: "input"
    })).type, "agent.authorized");
  } finally {
    await agent.shutdown();
  }
});

test("local agent client rejects grants outside its bound session and host", async () => {
  const agent = new LocalAgentClient({ agentPath });
  try {
    await agent.start({ sessionId: "session-1", hostParticipantId: "host-1" });
    await assert.rejects(agent.registerGrant(createGrant({ sessionId: "other-session" })), /active grant for this local host and session/);
    await assert.rejects(agent.registerGrant(createGrant({ hostParticipantId: "other-host" })), /active grant for this local host and session/);
  } finally {
    await agent.shutdown();
  }
});


test("local agent can restart with fresh IPC sequence state and no restored grants", async () => {
  const agent = new LocalAgentClient({ agentPath });
  await agent.start({ sessionId: "session-1", hostParticipantId: "host-1" });
  const grant = createGrant();
  await agent.registerGrant(grant);
  await agent.shutdown();

  await agent.start({ sessionId: "session-1", hostParticipantId: "host-1" });
  assert.equal(agent.ready, true);
  await assert.rejects(agent.authorize({
    grantId: grant.id,
    participantId: "editor-1",
    capability: "terminal.session",
    resourceId: "terminal-1",
    action: "input"
  }), (error) => error.code === "GRANT_DENIED");
  await agent.shutdown();
});
