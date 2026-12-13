import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { LocalAgentClient } from "../src/local-agent-client.mjs";

test("local agent binds shell startup to a registered grant and emits bounded output", {
  timeout: 15_000
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "collaboration-agent-"));
  const workspace = join(root, "workspace");
  const other = join(root, "other");
  mkdirSync(workspace);
  mkdirSync(other);
  const canonicalWorkspace = realpathSync(workspace);
  const sessionId = randomUUID();
  const hostParticipantId = randomUUID();
  const granteeParticipantId = randomUUID();
  const grantId = randomUUID();
  const resourceId = createHash("sha256").update(canonicalWorkspace).digest("hex");
  const client = new LocalAgentClient({
    agentPath: fileURLToPath(new URL("../agent/agent.mjs", import.meta.url))
  });
  let output = "";
  const onOutput = (event) => {
    if (event.grantId === grantId) output += Buffer.from(event.dataBase64, "base64").toString("utf8");
  };
  client.on("terminalOutput", onOutput);

  try {
    await client.start({ sessionId, hostParticipantId });
    await client.registerGrant({
      id: grantId, sessionId, hostParticipantId, granteeParticipantId,
      capability: "terminal.session", resourceId,
      actions: ["start", "input", "readOutput"],
      status: "active", expiresAt: new Date(Date.now() + 60_000).toISOString()
    });

    await assert.rejects(
      client.startTerminal({ terminalId: "terminal-wrong-scope", grantId, cwd: other }),
      (error) => error.code === "TERMINAL_SCOPE_MISMATCH"
    );

    await client.startTerminal({ terminalId: "terminal-allowed", grantId, cwd: workspace });
    const lineEnding = process.platform === "win32" ? String.fromCharCode(13, 10) : String.fromCharCode(10);
    const command = process.platform === "win32"
      ? "echo COLLABORATION_AGENT_OK" + lineEnding + "exit" + lineEnding
      : "printf 'COLLABORATION_AGENT_OK\\n'; exit" + lineEnding;
    await client.sendTerminalInput({
      terminalId: "terminal-allowed", grantId, participantId: granteeParticipantId,
      dataBase64: Buffer.from(command).toString("base64")
    });

    const deadline = Date.now() + 5_000;
    while (!output.includes("COLLABORATION_AGENT_OK") && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.match(output, /COLLABORATION_AGENT_OK/);
  } finally {
    client.off("terminalOutput", onOutput);
    await client.shutdown().catch(() => client.forceTerminate());
    rmSync(root, { recursive: true, force: true });
  }
});

test("local agent terminates a shared shell when its grant expires", {
  timeout: 10_000
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "collaboration-agent-expiry-"));
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  const sessionId = randomUUID();
  const hostParticipantId = randomUUID();
  const granteeParticipantId = randomUUID();
  const grantId = randomUUID();
  const resourceId = createHash("sha256").update(realpathSync(workspace)).digest("hex");
  const client = new LocalAgentClient({
    agentPath: fileURLToPath(new URL("../agent/agent.mjs", import.meta.url))
  });
  try {
    await client.start({ sessionId, hostParticipantId });
    await client.registerGrant({
      id: grantId, sessionId, hostParticipantId, granteeParticipantId,
      capability: "terminal.session", resourceId,
      actions: ["start", "input", "readOutput"],
      status: "active", expiresAt: new Date(Date.now() + 1_500).toISOString()
    });
    const exited = new Promise((resolve) => client.once("terminalExit", resolve));
    await client.startTerminal({ terminalId: "terminal-expiring", grantId, cwd: workspace });
    const event = await Promise.race([
      exited,
      new Promise((_, reject) => setTimeout(() => reject(new Error("Grant expiry did not terminate the shell.")), 5_000))
    ]);
    assert.equal(event.terminalId, "terminal-expiring");
    assert.equal(event.grantId, grantId);
  } finally {
    await client.shutdown().catch(() => client.forceTerminate());
    rmSync(root, { recursive: true, force: true });
  }
});


test("a shell exiting does not leave background descendants running", {
  timeout: 10_000,
  skip: process.platform === "win32"
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "collaboration-agent-orphan-"));
  const workspace = join(root, "workspace");
  const marker = join(root, "orphan-descendant-marker");
  mkdirSync(workspace);
  const sessionId = randomUUID();
  const hostParticipantId = randomUUID();
  const granteeParticipantId = randomUUID();
  const grantId = randomUUID();
  const resourceId = createHash("sha256").update(realpathSync(workspace)).digest("hex");
  const client = new LocalAgentClient({
    agentPath: fileURLToPath(new URL("../agent/agent.mjs", import.meta.url))
  });

  try {
    await client.start({ sessionId, hostParticipantId });
    await client.registerGrant({
      id: grantId, sessionId, hostParticipantId, granteeParticipantId,
      capability: "terminal.session", resourceId,
      actions: ["start", "input", "readOutput"],
      status: "active", expiresAt: new Date(Date.now() + 60_000).toISOString()
    });
    const exited = new Promise((resolve) => client.once("terminalExit", resolve));
    await client.startTerminal({ terminalId: "terminal-background", grantId, cwd: workspace });
    const command = `(sleep 2; printf orphan > "${marker}") & exit\\n`;
    await client.sendTerminalInput({
      terminalId: "terminal-background", grantId, participantId: granteeParticipantId,
      dataBase64: Buffer.from(command).toString("base64")
    });
    await exited;
    // Shutdown immediately after the shell exits, while its background
    // descendant is still alive. The agent must wait for group cleanup.
    await client.shutdown();
    await new Promise((resolve) => setTimeout(resolve, 2_200));
    assert.equal(existsSync(marker), false, "shutdown must wait for background descendant cleanup");
  } finally {
    await client.shutdown().catch(() => client.forceTerminate());
    rmSync(root, { recursive: true, force: true });
  }
});

test("agent shutdown waits for shared shell termination", {
  timeout: 10_000,
  skip: process.platform === "win32"
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "collaboration-agent-shutdown-"));
  const workspace = join(root, "workspace");
  const marker = join(root, "orphan-shell-marker");
  mkdirSync(workspace);
  const sessionId = randomUUID();
  const hostParticipantId = randomUUID();
  const granteeParticipantId = randomUUID();
  const grantId = randomUUID();
  const resourceId = createHash("sha256").update(realpathSync(workspace)).digest("hex");
  const client = new LocalAgentClient({
    agentPath: fileURLToPath(new URL("../agent/agent.mjs", import.meta.url))
  });

  try {
    await client.start({ sessionId, hostParticipantId });
    await client.registerGrant({
      id: grantId, sessionId, hostParticipantId, granteeParticipantId,
      capability: "terminal.session", resourceId,
      actions: ["start", "input", "readOutput"],
      status: "active", expiresAt: new Date(Date.now() + 60_000).toISOString()
    });
    await client.startTerminal({ terminalId: "terminal-shutdown", grantId, cwd: workspace });
    const command = `sleep 2; printf orphan > "${marker}"\n`;
    await client.sendTerminalInput({
      terminalId: "terminal-shutdown", grantId, participantId: granteeParticipantId,
      dataBase64: Buffer.from(command).toString("base64")
    });

    await client.shutdown();
    await new Promise((resolve) => setTimeout(resolve, 2_200));
    assert.equal(existsSync(marker), false, "the shell must not survive agent shutdown");
  } finally {
    await client.shutdown().catch(() => client.forceTerminate());
    rmSync(root, { recursive: true, force: true });
  }
});
