import test from "node:test";
import assert from "node:assert/strict";
import { LocalCapabilityAuthority } from "../src/local-capability-authority.mjs";

test("a capability approval that completes after its requested TTL is rejected", async () => {
  let now = 1_000_000;
  let resolveApproval;
  let signalPrompt;
  const promptStarted = new Promise((resolve) => { signalPrompt = resolve; });
  const approval = new Promise((resolve) => { resolveApproval = resolve; });
  const authority = new LocalCapabilityAuthority({
    sessionId: "session-1",
    hostParticipantId: "host-1",
    resolveParticipantRole: async () => "editor",
    promptForConsent: async () => {
      signalPrompt();
      return approval;
    },
    now: () => now
  });

  const pendingGrant = authority.requestGrant({
    requesterParticipantId: "guest-1",
    capability: "terminal.session",
    resourceId: "workspace-1",
    actions: ["start"],
    ttlMs: 1_000
  });
  await promptStarted;
  now += 1_001;
  resolveApproval(true);

  await assert.rejects(pendingGrant, (error) =>
    error.code === "GRANT_EXPIRED" &&
    /expired before local approval completed/.test(error.message)
  );
  assert.deepEqual(authority.getActiveGrants(), []);
  assert.equal(authority.getAuditEvents().at(-1).reasonCode, "expired");
});

test("an emergency stop during the final role lookup prevents a pending grant", async () => {
  let roleCalls = 0;
  let releaseRoleLookup;
  let signalRoleLookup;
  const roleLookupStarted = new Promise((resolve) => { signalRoleLookup = resolve; });
  const roleLookupGate = new Promise((resolve) => { releaseRoleLookup = resolve; });
  const authority = new LocalCapabilityAuthority({
    sessionId: "session-2",
    hostParticipantId: "host-2",
    resolveParticipantRole: async () => {
      roleCalls += 1;
      if (roleCalls === 2) {
        signalRoleLookup();
        await roleLookupGate;
      }
      return "editor";
    },
    promptForConsent: async () => true
  });

  const pendingGrant = authority.requestGrant({
    requesterParticipantId: "guest-2",
    capability: "terminal.session",
    resourceId: "workspace-2",
    actions: ["start"]
  });
  await roleLookupStarted;
  await authority.emergencyStop({ actorParticipantId: "host-2" });
  releaseRoleLookup();

  await assert.rejects(pendingGrant, (error) => error.code === "EMERGENCY_STOP");
  assert.deepEqual(authority.getActiveGrants(), []);
  assert.equal(authority.emergencyStopped, true);
  releaseRoleLookup();
});

test("a newer emergency stop invalidates an older pending reset approval", async () => {
  let resolveResetApproval;
  let signalResetPrompt;
  const resetPromptStarted = new Promise((resolve) => { signalResetPrompt = resolve; });
  const resetApproval = new Promise((resolve) => { resolveResetApproval = resolve; });
  const authority = new LocalCapabilityAuthority({
    sessionId: "session-3",
    hostParticipantId: "host-3",
    resolveParticipantRole: async () => "editor",
    promptForConsent: async () => {
      signalResetPrompt();
      return resetApproval;
    }
  });

  await authority.emergencyStop({ actorParticipantId: "host-3" });
  const pendingReset = authority.resetEmergencyStop({ actorParticipantId: "host-3" });
  await resetPromptStarted;
  await authority.emergencyStop({ actorParticipantId: "host-3" });
  resolveResetApproval(true);

  await assert.rejects(pendingReset, (error) => error.code === "EMERGENCY_STOP");
  assert.equal(authority.emergencyStopped, true);
  resolveResetApproval(true);
});

test("an emergency stop during authorization cannot use a captured stale grant", async () => {
  let roleCalls = 0;
  let releaseRoleLookup;
  let signalRoleLookup;
  const roleLookupStarted = new Promise((resolve) => { signalRoleLookup = resolve; });
  const roleLookupGate = new Promise((resolve) => { releaseRoleLookup = resolve; });
  const authority = new LocalCapabilityAuthority({
    sessionId: "session-4",
    hostParticipantId: "host-4",
    resolveParticipantRole: async () => {
      roleCalls += 1;
      if (roleCalls === 2) {
        signalRoleLookup();
        await roleLookupGate;
      }
      return "editor";
    },
    promptForConsent: async () => true
  });
  const grant = await authority.requestGrant({
    requesterParticipantId: "guest-4",
    capability: "terminal.session",
    resourceId: "workspace-4",
    actions: ["input"]
  });

  const pendingAuthorization = authority.authorize({
    grantId: grant.id,
    participantId: "guest-4",
    capability: "terminal.session",
    resourceId: "workspace-4",
    action: "input"
  });
  await roleLookupStarted;
  await authority.emergencyStop({ actorParticipantId: "host-4" });
  releaseRoleLookup();

  await assert.rejects(pendingAuthorization, (error) => error.code === "EMERGENCY_STOP");
  assert.equal(authority.getAuditEvents().some((event) => event.action === "used"), false);
  assert.equal(authority.getActiveGrants().length, 0);
  releaseRoleLookup();
});

