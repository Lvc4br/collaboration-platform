import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { LocalCapabilityBroker } from "../src/local-capability-broker.mjs";

function setupBroker(workspaceDirectory, { authorizeGate, requestGrantGate } = {}) {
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
  let grantActive = true;
  let participantRole = "editor";
  const authority = {
    async requestGrant() { if (requestGrantGate) await requestGrantGate; return grant; },
    async authorize(request) {
      calls.push(["authorize", request]);
      if (authorizeGate) await authorizeGate;
      if (participantRole !== "editor") {
        const error = new Error("participant role is no longer editor");
        error.code = "ROLE_NOT_ALLOWED";
        throw error;
      }
      return true;
    },
    getActiveGrants() { return grantActive ? [grant] : []; },
    revoke() { grantActive = false; return true; },
    revokeParticipant() { return 0; },
    revokeSession() { grantActive = false; return 1; },
    emergencyStop() {},
    resetEmergencyStop() {}
  };
  const agent = new EventEmitter();
  Object.assign(agent, {
    ready: true,
    async registerGrant(value) { calls.push(["registerGrant", value]); },
    async authorize(value) { calls.push(["agentAuthorize", value]); },
    async revokeGrant(value) { calls.push(["revokeGrant", value]); },
    async emergencyStop() {},
    async startTerminal(value) { calls.push(["startTerminal", value]); return value; },
    async sendTerminalInput(value) { calls.push(["sendTerminalInput", value]); return value; },
    async sendHostTerminalInput(value) { calls.push(["sendHostTerminalInput", value]); return value; },
    async closeTerminal(value) { calls.push(["closeTerminal", value]); return value; },
    forceTerminate() {}
  });
  return {
    broker: new LocalCapabilityBroker({ authority, agent, hostParticipantId: grant.hostParticipantId }),
    grant, calls, agent,
    setParticipantRole(role) { participantRole = role; },
    deactivateGrant() { grantActive = false; }
  };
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


test("terminal output is discarded when its grant is revoked during authorization", async () => {
  const root = mkdtempSync(join(tmpdir(), "collaboration-terminal-revoke-race-"));
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  let releaseAuthorization;
  const authorizeGate = new Promise((resolve) => { releaseAuthorization = resolve; });
  const { broker, grant, agent, calls } = setupBroker(workspace, { authorizeGate });
  let forwarded = false;
  broker.on("terminalOutput", () => { forwarded = true; });

  try {
    await broker.requestGrant({});
    agent.emit("terminalOutput", {
      terminalId: "terminal-race",
      grantId: grant.id,
      recipientParticipantId: grant.granteeParticipantId,
      sequence: 0,
      dataBase64: Buffer.from("private output").toString("base64")
    });
    assert.ok(calls.some(([name]) => name === "authorize"));

    await broker.revokeGrant(grant.id);
    releaseAuthorization();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(forwarded, false, "output must not be forwarded after grant revocation");
  } finally {
    releaseAuthorization();
    rmSync(root, { recursive: true, force: true });
  }
});

test("terminal start revalidates the grantee role and revokes a stale grant", async () => {
  const root = mkdtempSync(join(tmpdir(), "collaboration-terminal-role-race-"));
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  const { broker, grant, calls, setParticipantRole } = setupBroker(workspace);
  try {
    await broker.requestGrant({});
    setParticipantRole("viewer");
    await assert.rejects(
      broker.startTerminal({ grantId: grant.id, terminalId: "terminal-role-race", cwd: workspace }),
      /role is no longer editor/
    );
    assert.equal(calls.some(([name]) => name === "startTerminal"), false,
      "a downgraded participant must not cause a local shell to start");
    assert.ok(calls.some(([name]) => name === "revokeGrant"),
      "the stale agent-side grant must also be revoked");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("emergency stop during agent authorization prevents terminal startup", async () => {
  const root = mkdtempSync(join(tmpdir(), "collaboration-terminal-emergency-race-"));
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  let releaseAuthorization;
  let signalAuthorization;
  const authorizationStarted = new Promise((resolve) => { signalAuthorization = resolve; });
  const authorizationGate = new Promise((resolve) => { releaseAuthorization = resolve; });
  const { broker, grant, calls, agent } = setupBroker(workspace);
  agent.authorize = async (request) => {
    calls.push(["agentAuthorize", request]);
    signalAuthorization();
    await authorizationGate;
  };

  try {
    await broker.requestGrant({});
    const pendingStart = broker.startTerminal({
      grantId: grant.id, terminalId: "terminal-emergency-race", cwd: workspace
    });
    await authorizationStarted;
    await broker.emergencyStop();
    releaseAuthorization();

    await assert.rejects(pendingStart, /broker is stopped/i);
    assert.equal(calls.some(([name]) => name === "startTerminal"), false);
    assert.ok(calls.some(([name]) => name === "revokeGrant"));
  } finally {
    releaseAuthorization();
    rmSync(root, { recursive: true, force: true });
  }
});

test("agent exit while local grant approval is pending prevents agent registration", async () => {
  const root = mkdtempSync(join(tmpdir(), "collaboration-terminal-grant-approval-race-"));
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  let releaseApproval;
  const approvalGate = new Promise((resolve) => { releaseApproval = resolve; });
  const { broker, calls, agent } = setupBroker(workspace, { requestGrantGate: approvalGate });

  try {
    const pendingGrant = broker.requestGrant({});
    // The authority request is asynchronous; allow it to enter its consent wait.
    await Promise.resolve();
    agent.emit("exit");
    releaseApproval();

    await assert.rejects(pendingGrant, /broker is stopped/i);
    assert.equal(calls.some(([name]) => name === "registerGrant"), false,
      "a grant approved after agent shutdown must never be registered");
  } finally {
    releaseApproval();
    rmSync(root, { recursive: true, force: true });
  }
});

test("host terminal input revalidates authority after external grant revocation", async () => {
  const root = mkdtempSync(join(tmpdir(), "collaboration-terminal-host-input-revoke-"));
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  const { broker, grant, calls, deactivateGrant } = setupBroker(workspace);

  try {
    await broker.requestGrant({});
    deactivateGrant();
    await assert.rejects(
      broker.sendHostTerminalInput({
        grantId: grant.id,
        terminalId: "terminal-host-revoked",
        dataBase64: Buffer.from("must not be sent").toString("base64")
      }),
      /outside an active terminal grant/
    );
    assert.equal(calls.some(([name]) => name === "sendHostTerminalInput"), false,
      "host input must not reach the local shell after authority revocation");
    assert.ok(calls.some(([name]) => name === "revokeGrant"),
      "the stale agent-side grant must be revoked");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("terminal input is not forwarded if authority revokes after authorization", async () => {
  const root = mkdtempSync(join(tmpdir(), "collaboration-terminal-input-post-auth-"));
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  const { broker, grant, calls, deactivateGrant } = setupBroker(workspace);

  try {
    await broker.requestGrant({});
    broker.authorize = async () => { deactivateGrant(); };
    await assert.rejects(
      broker.sendTerminalInput({
        grantId: grant.id,
        terminalId: "terminal-post-auth",
        participantId: grant.granteeParticipantId,
        dataBase64: Buffer.from("must not be sent").toString("base64")
      }),
      /revoked before local input/
    );
    assert.equal(calls.some(([name]) => name === "sendTerminalInput"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("terminal shell is not started if authority revokes after authorization", async () => {
  const root = mkdtempSync(join(tmpdir(), "collaboration-terminal-start-post-auth-"));
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  const { broker, grant, calls, deactivateGrant } = setupBroker(workspace);

  try {
    await broker.requestGrant({});
    broker.authorize = async () => { deactivateGrant(); };
    await assert.rejects(
      broker.startTerminal({
        grantId: grant.id,
        terminalId: "terminal-start-post-auth",
        cwd: workspace
      }),
      /revoked before local shell startup/
    );
    assert.equal(calls.some(([name]) => name === "startTerminal"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

