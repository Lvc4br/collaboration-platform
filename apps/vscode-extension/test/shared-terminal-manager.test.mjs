import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const { SharedTerminalManager } = require("../src/shared-terminal-manager.js");

class MockEventEmitter {
  listeners = new Set();
  event = (listener) => {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  };
  fire(value) {
    for (const listener of this.listeners) listener(value);
  }
  dispose() { this.listeners.clear(); }
}

function createVscodeMock() {
  const terminals = [];
  return {
    terminals,
    vscode: {
      EventEmitter: MockEventEmitter,
      l10n: { t: (message, ...values) => values.reduce((result, value, index) =>
        result.replace(`{${index}}`, String(value)), message) },
      window: {
        showInformationMessage: async () => {},
        showWarningMessage: async () => {},
        showErrorMessage: async () => {},
        createTerminal(options) {
          const terminal = { ...options, shown: false, disposed: false,
            show() { this.shown = true; }, dispose() { this.disposed = true; } };
          terminals.push(terminal);
          return terminal;
        }
      }
    }
  };
}

test("editor can request a shared terminal and render owner output in a local terminal", async () => {
  const sent = [];
  const { vscode, terminals } = createVscodeMock();
  const manager = new SharedTerminalManager({
    vscode,
    session: { sessionId: "session-1", participantId: "editor-1", role: "editor" },
    realtime: { sendMessage(type, payload) { sent.push({ type, payload }); return true; } },
    output: { appendLine() {} }
  });

  await manager.requestTerminal();
  assert.equal(sent[0].type, "terminal.request");
  assert.deepEqual(sent[0].payload.requestedActions, ["input", "readOutput"]);

  const grant = {
    terminalId: "terminal-1", grantId: "grant-1", requestId: sent[0].payload.requestId,
    recipientParticipantId: "editor-1", actions: ["input", "readOutput"],
    expiresAt: new Date(Date.now() + 60_000).toISOString()
  };
  await manager.handleMessage({ type: "terminal.grant", senderId: "owner-1", payload: grant });
  assert.equal(terminals.length, 1);
  assert.equal(terminals[0].shown, true);

  let rendered = "";
  terminals[0].pty.onDidWrite((text) => { rendered += text; });
  await manager.handleMessage({
    type: "terminal.output",
    payload: {
      terminalId: "terminal-1", recipientParticipantId: "editor-1", sequence: 0,
      dataBase64: Buffer.from("shared output").toString("base64")
    }
  });
  assert.equal(rendered, "shared output");

  terminals[0].pty.handleInput("echo shared input\n");
  const input = sent.find((item) => item.type === "terminal.input");
  assert.equal(input.payload.terminalId, "terminal-1");
  assert.equal(input.payload.grantId, "grant-1");
  assert.equal(Buffer.from(input.payload.dataBase64, "base64").toString("utf8"), "echo shared input\n");

  terminals[0].pty.close();
  assert.equal(sent.at(-1).type, "terminal.close");
  assert.equal(sent.at(-1).payload.reasonCode, "participant-closed");
  await manager.stop();
});

test("unsolicited or stale terminal grants are ignored", async () => {
  const { vscode, terminals } = createVscodeMock();
  const manager = new SharedTerminalManager({
    vscode,
    session: { sessionId: "session-1", participantId: "editor-1", role: "editor" },
    realtime: { sendMessage() { return true; } },
    output: { appendLine() {} }
  });
  await manager.handleMessage({
    type: "terminal.grant", senderId: "owner-1",
    payload: {
      terminalId: "terminal-unsolicited", grantId: "grant-unsolicited",
      requestId: "123e4567-e89b-42d3-a456-426614174000",
      recipientParticipantId: "editor-1",
      expiresAt: new Date(Date.now() + 60_000).toISOString()
    }
  });
  assert.equal(terminals.length, 0);
  await manager.stop();
});

test("viewer cannot request a shared terminal", async () => {
  const { vscode } = createVscodeMock();
  const manager = new SharedTerminalManager({
    vscode,
    session: { sessionId: "session-1", participantId: "viewer-1", role: "viewer" },
    realtime: { sendMessage() { return true; } },
    output: { appendLine() {} }
  });
  await assert.rejects(manager.requestTerminal(), /Only an active editor/);
  await manager.stop();
});

test("demoting the local participant closes the remote terminal and blocks new requests", async () => {
  const sent = [];
  const { vscode, terminals } = createVscodeMock();
  const manager = new SharedTerminalManager({
    vscode,
    session: { sessionId: "session-1", participantId: "editor-1", role: "editor" },
    realtime: { sendMessage(type, payload) { sent.push({ type, payload }); return true; } },
    output: { appendLine() {} }
  });
  await manager.requestTerminal();
  await manager.handleMessage({
    type: "terminal.grant", senderId: "owner-1",
    payload: {
      terminalId: "terminal-2", grantId: "grant-2", requestId: sent[0].payload.requestId,
      recipientParticipantId: "editor-1", actions: ["input", "readOutput"],
      expiresAt: new Date(Date.now() + 60_000).toISOString()
    }
  });
  manager.updateParticipants([{ participantId: "editor-1", role: "viewer" }]);
  assert.equal(terminals[0].disposed, true);
  await assert.rejects(manager.requestTerminal(), /Only an active editor/);
  assert.equal(sent.some((item) => item.type === "terminal.close"), false);
  await manager.stop();
});

test("owner approval starts a workspace-scoped shell and relays output to the editor", {
  timeout: 15_000
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "collaboration-shared-terminal-"));
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  const sent = [];
  const outputLines = [];
  const { vscode, terminals } = createVscodeMock();
  vscode.workspace = { workspaceFolders: [{ uri: { fsPath: workspace } }] };
  vscode.window.showWarningMessage = async () => "Approve shared terminal";
  const realtime = {
    sendMessage(type, payload) { sent.push({ type, payload }); return true; },
    getParticipantRole(participantId) { return participantId === "editor-1" ? "editor" : "owner"; },
    getParticipant(participantId) { return { participantId, displayName: "TCC teammate", role: "editor" }; }
  };
  const manager = new SharedTerminalManager({
    vscode,
    session: { sessionId: "session-owner", participantId: "owner-1", role: "owner" },
    realtime,
    output: { appendLine(line) { outputLines.push(line); } }
  });
  try {
    assert.equal(await manager.start(), true);
    await manager.handleMessage({
      type: "terminal.request",
      senderId: "editor-1",
      payload: {
        requestId: "123e4567-e89b-42d3-a456-426614174000",
        requestedActions: ["input", "readOutput"],
        requestedTtlMs: 60_000
      }
    });
    const grant = sent.find((item) => item.type === "terminal.grant");
    assert.ok(grant);
    assert.equal(grant.payload.recipientParticipantId, "editor-1");
    assert.equal(terminals.length, 1);
    let hostRendered = "";
    terminals[0].pty.onDidWrite((text) => { hostRendered += text; });
    const lineEnding = process.platform === "win32" ? String.fromCharCode(13, 10) : String.fromCharCode(10);
    terminals[0].pty.handleInput("echo HOST_INPUT_OK" + lineEnding);
    const hostDeadline = Date.now() + 5_000;
    while (!hostRendered.includes("HOST_INPUT_OK") && Date.now() < hostDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.match(hostRendered, /HOST_INPUT_OK/, outputLines.join("\\n"));

    await manager.handleMessage({
      type: "terminal.input",
      senderId: "editor-1",
      payload: {
        terminalId: grant.payload.terminalId,
        grantId: grant.payload.grantId,
        dataBase64: Buffer.from("echo SHARED_MANAGER_OK" + lineEnding + "exit" + lineEnding).toString("base64")
      }
    });

    const deadline = Date.now() + 5_000;
    while (!sent.some((item) => item.type === "terminal.output" &&
      Buffer.from(item.payload.dataBase64, "base64").toString("utf8").includes("SHARED_MANAGER_OK")) &&
      Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const terminalOutput = sent.find((item) => item.type === "terminal.output" &&
      Buffer.from(item.payload.dataBase64, "base64").toString("utf8").includes("SHARED_MANAGER_OK"));
    assert.ok(terminalOutput, "expected shell output to be relayed to the editor");
    assert.equal(terminalOutput.payload.recipientParticipantId, "editor-1");
  } finally {
    await manager.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test("host denial prevents shell creation and returns a terminal denial", {
  timeout: 15_000
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "collaboration-terminal-deny-"));
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  const sent = [];
  const { vscode, terminals } = createVscodeMock();
  vscode.workspace = { workspaceFolders: [{ uri: { fsPath: workspace } }] };
  vscode.window.showWarningMessage = async () => undefined;
  const manager = new SharedTerminalManager({
    vscode,
    session: { sessionId: "session-owner", participantId: "owner-1", role: "owner" },
    realtime: {
      sendMessage(type, payload) { sent.push({ type, payload }); return true; },
      getParticipantRole() { return "editor"; },
      getParticipant() { return { displayName: "Unapproved participant" }; }
    },
    output: { appendLine() {} }
  });
  try {
    assert.equal(await manager.start(), true);
    await manager.handleMessage({
      type: "terminal.request", senderId: "editor-1",
      payload: {
        requestId: "323e4567-e89b-42d3-a456-426614174000",
        requestedActions: ["input", "readOutput"], requestedTtlMs: 60_000
      }
    });
    const denial = sent.find((item) => item.type === "terminal.deny");
    assert.equal(denial?.payload.reasonCode, "host-denied");
    assert.equal(denial?.payload.recipientParticipantId, "editor-1");
    assert.equal(terminals.length, 0);
  } finally {
    await manager.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
