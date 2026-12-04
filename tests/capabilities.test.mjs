import test from "node:test";
import assert from "node:assert/strict";
import {
  CAPABILITY_ACTIONS,
  MAX_GRANT_TTL_MS,
  CapabilityAuthorizationError,
  createCapabilityGrant,
  authorizeCapabilityAction,
  revokeCapabilityGrant,
  createCapabilityAuditEvent,
  LocalCapabilityAuthority
} from "../packages/capabilities/src/index.js";

const NOW = Date.parse("2026-11-29T12:00:00.000Z");
const baseGrant = {
  sessionId: "session-1",
  hostParticipantId: "host-1",
  requestedByParticipantId: "editor-1",
  granteeParticipantId: "editor-1",
  granteeRole: "editor",
  grantedByParticipantId: "host-1",
  approvedByParticipantId: "host-1",
  localConsent: true,
  capability: "terminal.session",
  resourceId: "terminal-1",
  actions: ["start", "input", "readOutput"],
  expiresAt: new Date(NOW + 15 * 60 * 1000).toISOString()
};

test("capability grants require explicit local-host consent and editor role", () => {
  assert.throws(() => createCapabilityGrant({ ...baseGrant, localConsent: false }, NOW),
    (error) => error instanceof CapabilityAuthorizationError && error.code === "LOCAL_CONSENT_REQUIRED");
  assert.throws(() => createCapabilityGrant({ ...baseGrant, approvedByParticipantId: "editor-1" }, NOW),
    (error) => error instanceof CapabilityAuthorizationError && error.code === "LOCAL_CONSENT_REQUIRED");
  assert.throws(() => createCapabilityGrant({ ...baseGrant, granteeRole: "viewer" }, NOW),
    (error) => error instanceof CapabilityAuthorizationError && error.code === "ROLE_NOT_ALLOWED");
});

test("capability grants constrain resource, participant, action, and session", () => {
  const grant = createCapabilityGrant(baseGrant, NOW);
  assert.equal(Object.isFrozen(grant), true);
  assert.equal(Object.isFrozen(grant.actions), true);
  assert.equal(authorizeCapabilityAction(grant, {
    sessionId: "session-1", participantId: "editor-1",
    capability: "terminal.session", resourceId: "terminal-1", action: "input"
  }, NOW), true);

  for (const request of [
    { sessionId: "other-session", participantId: "editor-1", capability: "terminal.session", resourceId: "terminal-1", action: "input" },
    { sessionId: "session-1", participantId: "other-editor", capability: "terminal.session", resourceId: "terminal-1", action: "input" },
    { sessionId: "session-1", participantId: "editor-1", capability: "terminal.session", resourceId: "terminal-2", action: "input" },
    { sessionId: "session-1", participantId: "editor-1", capability: "terminal.session", resourceId: "terminal-1", action: "terminate" }
  ]) {
    assert.throws(() => authorizeCapabilityAction(grant, request), CapabilityAuthorizationError);
  }
});

test("capability grants have a one-hour maximum lifetime and expire", () => {
  assert.throws(() => createCapabilityGrant({
    ...baseGrant, expiresAt: new Date(NOW + MAX_GRANT_TTL_MS + 1).toISOString()
  }, NOW), /expire within one hour/);
  const grant = createCapabilityGrant(baseGrant, NOW);
  assert.throws(() => authorizeCapabilityAction(grant, {
    sessionId: "session-1", participantId: "editor-1",
    capability: "terminal.session", resourceId: "terminal-1", action: "start"
  }, Date.parse(grant.expiresAt)), (error) => error.code === "GRANT_EXPIRED");
});

test("only the local host can revoke an active grant", () => {
  const grant = createCapabilityGrant(baseGrant, NOW);
  assert.throws(() => revokeCapabilityGrant(grant, {
    hostParticipantId: "host-1", revokedByParticipantId: "editor-1"
  }, NOW), (error) => error.code === "HOST_APPROVAL_REQUIRED");

  const revoked = revokeCapabilityGrant(grant, {
    hostParticipantId: "host-1", revokedByParticipantId: "host-1"
  }, NOW);
  assert.equal(revoked.status, "revoked");
  assert.throws(() => authorizeCapabilityAction(revoked, {
    sessionId: "session-1", participantId: "editor-1",
    capability: "terminal.session", resourceId: "terminal-1", action: "input"
  }, NOW), (error) => error.code === "GRANT_INACTIVE");
});

test("audit events are structured and reject arbitrary command or secret metadata", () => {
  const event = createCapabilityAuditEvent({
    action: "granted",
    sessionId: "session-1",
    grantId: "grant-1",
    actorParticipantId: "host-1",
    capability: "terminal.session",
    resourceId: "terminal-1",
    reasonCode: "local-user-approved"
  }, NOW);
  assert.equal(event.action, "granted");
  assert.equal(Object.hasOwn(event, "command"), false);
  assert.throws(() => createCapabilityAuditEvent({
    action: "used", sessionId: "session-1", actorParticipantId: "editor-1",
    command: "rm -rf /"
  }, NOW), /arbitrary metadata/);
});

test("capability action catalog is immutable and enumerates scoped operations", () => {
  assert.ok(CAPABILITY_ACTIONS["terminal.session"].includes("input"));
  assert.ok(!CAPABILITY_ACTIONS["terminal.session"].includes("execute-anything"));
  assert.equal(Object.isFrozen(CAPABILITY_ACTIONS), true);
});


test("capability grant inputs reject arbitrary command and secret metadata", () => {
  assert.throws(() => createCapabilityGrant({
    ...baseGrant,
    command: "whoami",
    environment: { TOKEN: "secret" }
  }, NOW), /arbitrary metadata/);
  assert.throws(() => authorizeCapabilityAction(
    createCapabilityGrant(baseGrant, NOW),
    { sessionId: "session-1", participantId: "editor-1", capability: "terminal.session", resourceId: "terminal-1", action: "start" },
    Number.NaN
  ), /finite timestamp/);
});


test("local capability authority creates grants only after host UI approval", async () => {
  const authority = new LocalCapabilityAuthority({
    sessionId: "session-1",
    hostParticipantId: "host-1",
    resolveParticipantRole: async (participantId) => participantId === "editor-1" ? "editor" : null,
    promptForConsent: async () => true,
    now: () => NOW
  });
  const grant = await authority.requestGrant({
    requesterParticipantId: "editor-1",
    capability: "terminal.session",
    resourceId: "terminal-1",
    actions: ["start", "input"],
    ttlMs: 5 * 60 * 1000
  });
  assert.equal(grant.status, "active");
  assert.equal(await authority.authorize({
    grantId: grant.id,
    participantId: "editor-1",
    capability: "terminal.session",
    resourceId: "terminal-1",
    action: "input"
  }), true);
  assert.deepEqual(authority.getAuditEvents().map((event) => event.action), ["granted", "used"]);
  await assert.rejects(authority.requestGrant({
    requesterParticipantId: "editor-1",
    capability: "terminal.session",
    resourceId: "terminal-1",
    actions: ["input"],
    localConsent: true
  }), /cannot supply host identity, consent/);
});

test("local capability authority denies unapproved requests and records denial", async () => {
  const authority = new LocalCapabilityAuthority({
    sessionId: "session-1",
    hostParticipantId: "host-1",
    resolveParticipantRole: async () => "editor",
    promptForConsent: async () => false,
    now: () => NOW
  });
  await assert.rejects(authority.requestGrant({
    requesterParticipantId: "editor-1",
    capability: "workspace.file",
    resourceId: "file-1",
    actions: ["read"]
  }), (error) => error.code === "LOCAL_CONSENT_REQUIRED");
  assert.equal(authority.getAuditEvents()[0].action, "denied");
  assert.equal(authority.getActiveGrants().length, 0);
});

test("local capability authority rechecks role and revokes grants after downgrade", async () => {
  let role = "editor";
  const authority = new LocalCapabilityAuthority({
    sessionId: "session-1",
    hostParticipantId: "host-1",
    resolveParticipantRole: async () => role,
    promptForConsent: async () => true,
    now: () => NOW
  });
  const grant = await authority.requestGrant({
    requesterParticipantId: "editor-1",
    capability: "terminal.session",
    resourceId: "terminal-1",
    actions: ["input"]
  });
  role = "viewer";
  await assert.rejects(authority.authorize({
    grantId: grant.id,
    participantId: "editor-1",
    capability: "terminal.session",
    resourceId: "terminal-1",
    action: "input"
  }), (error) => error.code === "ROLE_NOT_ALLOWED");
  assert.equal(authority.getActiveGrants().length, 0);
  assert.equal(authority.getAuditEvents().at(-1).reasonCode, "role-changed");
});

test("local capability authority restricts revoke, participant cleanup, and session cleanup to host", async () => {
  const authority = new LocalCapabilityAuthority({
    sessionId: "session-1",
    hostParticipantId: "host-1",
    resolveParticipantRole: async () => "editor",
    promptForConsent: async () => true,
    now: () => NOW
  });
  const first = await authority.requestGrant({
    requesterParticipantId: "editor-1", capability: "workspace.file",
    resourceId: "file-1", actions: ["read"]
  });
  const second = await authority.requestGrant({
    requesterParticipantId: "editor-2", capability: "terminal.session",
    resourceId: "terminal-2", actions: ["input"]
  });
  assert.throws(() => authority.revoke({
    grantId: first.id, actorParticipantId: "editor-1"
  }), (error) => error.code === "HOST_APPROVAL_REQUIRED");
  assert.equal(authority.revokeParticipant({
    participantId: "editor-1", actorParticipantId: "host-1"
  }), 1);
  assert.equal(authority.revokeSession({ actorParticipantId: "host-1" }), 1);
  assert.equal(authority.getActiveGrants().length, 0);
  assert.equal(authority.getAuditEvents().filter((event) => event.action === "revoked").length, 2);
});

test("local emergency stop revokes all grants and requires fresh local approval to resume", async () => {
  let allowResume = false;
  const authority = new LocalCapabilityAuthority({
    sessionId: "session-1",
    hostParticipantId: "host-1",
    resolveParticipantRole: async () => "editor",
    promptForConsent: async (prompt) => prompt.action === "reset-emergency-stop" ? allowResume : true,
    now: () => NOW
  });
  const grant = await authority.requestGrant({
    requesterParticipantId: "editor-1", capability: "terminal.session",
    resourceId: "terminal-1", actions: ["input"]
  });
  await authority.emergencyStop({ actorParticipantId: "host-1" });
  assert.equal(authority.emergencyStopped, true);
  assert.equal(authority.getActiveGrants().length, 0);
  await assert.rejects(authority.authorize({
    grantId: grant.id, participantId: "editor-1",
    capability: "terminal.session", resourceId: "terminal-1", action: "input"
  }), (error) => error.code === "EMERGENCY_STOP");
  await assert.rejects(authority.resetEmergencyStop({ actorParticipantId: "host-1" }),
    (error) => error.code === "LOCAL_CONSENT_REQUIRED");
  allowResume = true;
  assert.equal(await authority.resetEmergencyStop({ actorParticipantId: "host-1" }), true);
  assert.equal(authority.emergencyStopped, false);
});

test("emergency stop cancels a pending local approval before a grant is issued", async () => {
  let approve;
  const approval = new Promise((resolve) => { approve = resolve; });
  const authority = new LocalCapabilityAuthority({
    sessionId: "session-1",
    hostParticipantId: "host-1",
    resolveParticipantRole: async () => "editor",
    promptForConsent: async () => approval,
    now: () => NOW
  });
  const pending = authority.requestGrant({
    requesterParticipantId: "editor-1", capability: "terminal.session",
    resourceId: "terminal-1", actions: ["input"]
  });
  await authority.emergencyStop({ actorParticipantId: "host-1" });
  approve(true);
  await assert.rejects(pending, (error) => error.code === "EMERGENCY_STOP");
  assert.equal(authority.getActiveGrants().length, 0);
});
