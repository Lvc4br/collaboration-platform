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
