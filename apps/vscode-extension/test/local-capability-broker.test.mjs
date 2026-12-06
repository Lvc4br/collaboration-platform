import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalCapabilityBroker } from "../src/local-capability-broker.mjs";

function setupBroker(workspaceDirectory) {
  const resourceId = createHash("sha256").update(realpathSync(workspaceDirectory)).digest("hex");
  const grant = {
    id: randomUUID(),
    sessionId: randomUUID(),
    hostParticipantId: randomUUID(),
    granteeParticipantId: randomUUID(),
    capability: "terminal.session",
    resourceId,
    actions: ["start", "input", "readOutput"],
    status: "active",
    expiresAt: new Date(Date.now() + 10 * 60_000).toISOString()
  };
  const calls = [];
  const authority = {
    async requestGrant() { return grant; },
    async authorize(request) { calls.push(["authorize", request]); return true; },
    getActiveGrants() { return [grant]; },
    revoke() { return true; },
    revokeParticipant() { return 0; },
    revokeSession() { return 0; },
    emergencyStop() {},
    resetEmergencyStop() {}
  };
  const agent = {
    ready: true,
    async registerGrant(value) { calls.push(["registerGrant", value]); },
    async authorize(value) { calls.push(["agentAuthorize", value]); },
    async revokeGrant(value) { calls.push(["revokeGrant", value]); },
    async emergencyStop() {},
    async startTerminal(value) { calls.push(["startTerminal", value]); return value; },
    async sendTerminalInput(value) { calls.push(["sendTerminalInput", value]); return value; },
    async closeTerminal(value) { calls.push(["closeTerminal", value]); return value; },
    forceTerminate() {}
  };
  return { broker: new LocalCapabilityBroker({ authority, agent, hostParticipantId: grant.hostParticipantId }), grant, calls };
}

test("terminal broker binds a grant to the canonical workspace directory", async () => {
  const root = mkdtempSync(join(tmpdir(), "collaboration-terminal-"));
  const workspace = join(root, "workspace");
  const other = join(root, "other");
  mkdirSync(workspace);
  mkdirSync(other);
  const { broker, grant, calls } = setupBroker(workspace);
  try {
    await broker.requestGrant({});
    const started = await broker.startTerminal({
      grantId: grant.id, terminalId: "terminal-1", cwd: workspace
    });
    assert.equal(started.cwd, realpathSync(workspace));
    assert.ok(calls.some(([name]) => name === "startTerminal"));
    await assert.rejects(
      broker.startTerminal({ grantId: grant.id, terminalId: "terminal-2", cwd: other }),
      /exact workspace directory/
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("terminal input authorization uses the grant's workspace scope", async () => {
  const root = mkdtempSync(join(tmpdir(), "collaboration-terminal-"));
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  const { broker, grant, calls } = setupBroker(workspace);
  try {
    await broker.requestGrant({});
    await broker.sendTerminalInput({
      grantId: grant.id, terminalId: "terminal-1",
      participantId: grant.granteeParticipantId, dataBase64: Buffer.from("echo ok\\n").toString("base64")
    });
    const authorization = calls.find(([name]) => name === "authorize");
    assert.equal(authorization[1].resourceId, grant.resourceId);
    assert.equal(authorization[1].action, "input");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
