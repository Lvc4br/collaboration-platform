import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { LocalAgentClient } from "../apps/vscode-extension/src/local-agent-client.js";
import { LocalCapabilityBroker } from "../apps/vscode-extension/src/local-capability-broker.js";
import { LocalCapabilityAuthority } from "../packages/capabilities/src/index.js";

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


test("local capability broker registers only host-approved grants and checks authority plus agent", async () => {
  const agent = new LocalAgentClient({ agentPath });
  await agent.start({ sessionId: "session-1", hostParticipantId: "host-1" });
  const authority = new LocalCapabilityAuthority({
    sessionId: "session-1",
    hostParticipantId: "host-1",
    resolveParticipantRole: async (id) => id === "editor-1" ? "editor" : null,
    promptForConsent: async () => true
  });
  const broker = new LocalCapabilityBroker({ authority, agent, hostParticipantId: "host-1" });
  try {
    const grant = await broker.requestGrant({
      requesterParticipantId: "editor-1",
      capability: "terminal.session",
      resourceId: "terminal-1",
      actions: ["input", "readOutput"]
    });
    assert.equal(broker.getActiveGrants().length, 1);
    const authorized = await broker.authorize({
      grantId: grant.id,
      participantId: "editor-1",
      capability: "terminal.session",
      resourceId: "terminal-1",
      action: "input"
    });
    assert.equal(authorized.type, "agent.authorized");
    assert.equal(await broker.revokeGrant(grant.id), true);
    await assert.rejects(broker.authorize({
      grantId: grant.id,
      participantId: "editor-1",
      capability: "terminal.session",
      resourceId: "terminal-1",
      action: "input"
    }), (error) => error.code === "GRANT_INACTIVE");
    assert.equal(broker.getActiveGrants().length, 0);
  } finally {
    await agent.shutdown();
  }
});

test("local capability broker propagates participant revocation and emergency stop", async () => {
  let allowResume = true;
  const agent = new LocalAgentClient({ agentPath });
  await agent.start({ sessionId: "session-1", hostParticipantId: "host-1" });
  const authority = new LocalCapabilityAuthority({
    sessionId: "session-1",
    hostParticipantId: "host-1",
    resolveParticipantRole: async () => "editor",
    promptForConsent: async (prompt) => prompt.action === "reset-emergency-stop" ? allowResume : true
  });
  const broker = new LocalCapabilityBroker({ authority, agent, hostParticipantId: "host-1" });
  agent.on("agentError", (error) => console.log("LOCAL_AGENT_ERROR", error.message));
  agent.on("exit", (details) => console.log("LOCAL_AGENT_EXIT", JSON.stringify(details)));
  try {
    const first = await broker.requestGrant({
      requesterParticipantId: "editor-1", capability: "terminal.session",
      resourceId: "terminal-1", actions: ["input"]
    });
    assert.equal(await broker.revokeParticipant("editor-1"), 1);
    assert.equal(agent.ready, true);
    assert.equal(broker.stopped, false);
    await agent.ping();
    await assert.rejects(broker.authorize({
      grantId: first.id, participantId: "editor-1", capability: "terminal.session",
      resourceId: "terminal-1", action: "input"
    }), (error) => error.code === "GRANT_INACTIVE");

    const second = await broker.requestGrant({
      requesterParticipantId: "editor-2", capability: "terminal.session",
      resourceId: "terminal-2", actions: ["input"]
    });
    assert.equal(await broker.emergencyStop(), true);
    assert.equal(broker.stopped, true);
    await assert.rejects(broker.authorize({
      grantId: second.id, participantId: "editor-2", capability: "terminal.session",
      resourceId: "terminal-2", action: "input"
    }), (error) => error.code === "EMERGENCY_STOP");

    allowResume = false;
    await assert.rejects(broker.resetEmergencyStop(), (error) => error.code === "LOCAL_CONSENT_REQUIRED");
    allowResume = true;
    assert.equal(await broker.resetEmergencyStop(), true);
    assert.equal(broker.stopped, false);
  } finally {
    await agent.shutdown();
  }
});

test("local capability broker fails closed if agent grant registration fails", async () => {
  let revoked = false;
  let terminated = false;
  const authority = new LocalCapabilityAuthority({
    sessionId: "session-1",
    hostParticipantId: "host-1",
    resolveParticipantRole: async () => "editor",
    promptForConsent: async () => true
  });
  const agent = {
    ready: true,
    on() {},
    async registerGrant() { throw new Error("IPC unavailable"); },
    async authorize() { throw new Error("unreachable"); },
    async revokeGrant() {},
    async emergencyStop() {},
    forceTerminate() { terminated = true; }
  };
  const originalRevoke = authority.revoke.bind(authority);
  authority.revoke = (input) => {
    revoked = true;
    return originalRevoke(input);
  };
  const broker = new LocalCapabilityBroker({ authority, agent, hostParticipantId: "host-1" });
  await assert.rejects(broker.requestGrant({
    requesterParticipantId: "editor-1",
    capability: "terminal.session",
    resourceId: "terminal-1",
    actions: ["input"]
  }), /IPC unavailable/);
  assert.equal(revoked, true);
  assert.equal(terminated, true);
  assert.equal(broker.stopped, true);
});
