import test from "node:test";
import assert from "node:assert/strict";
import {
  CAPABILITY_ACTIONS,
  MAX_GRANT_TTL_MS,
  CapabilityAuthorizationError,
  createCapabilityGrant,
  authorizeCapabilityAction,
  revokeCapabilityGrant,
  createCapabilityAuditEvent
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
