import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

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
    terminalId: "terminal-1", grantId: "grant-1",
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
  await manager.handleMessage({
    type: "terminal.grant", senderId: "owner-1",
    payload: {
      terminalId: "terminal-2", grantId: "grant-2",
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
