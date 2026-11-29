import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const Y = require("yjs");
const { DocumentSyncManager } = require("../src/document-sync.js");

class FakeDocument {
  constructor(text = "", path = "src/app.js") {
    this.text = text;
    this.eol = 1;
    this.uri = {
      scheme: "file",
      fsPath: "/workspace/" + path,
      toString: () => "file:///workspace/" + path
    };
  }
  getText() { return this.text; }
  get lineCount() { return this.text.split("\n").length; }
  lineAt(line) { return { text: this.text.split("\n")[line] ?? "" }; }
  positionAt(offset) { return offset; }
}

class FakeWorkspaceEdit {
  replace(uri, range, text) { this.replacement = { uri, range, text }; }
}

class FakeWorkspace {
  constructor(document) {
    this.textDocuments = [document];
    this.workspaceFolders = [{ name: "workspace", uri: { fsPath: "/workspace" } }];
    this.openListeners = [];
    this.closeListeners = [];
    this.changeListeners = [];
  }
  onDidOpenTextDocument(callback) {
    this.openListeners.push(callback);
    return { dispose: () => this.openListeners.splice(this.openListeners.indexOf(callback), 1) };
  }
  onDidCloseTextDocument(callback) {
    this.closeListeners.push(callback);
    return { dispose: () => this.closeListeners.splice(this.closeListeners.indexOf(callback), 1) };
  }
  onDidChangeTextDocument(callback) {
    this.changeListeners.push(callback);
    return { dispose: () => this.changeListeners.splice(this.changeListeners.indexOf(callback), 1) };
  }
  getWorkspaceFolder() { return this.workspaceFolders[0]; }
  asRelativePath(uri) { return uri.fsPath.replace("/workspace/", ""); }
  async applyEdit(edit) {
    const document = this.textDocuments.find((item) => item.uri.toString() === edit.replacement.uri.toString());
    document.text = edit.replacement.text;
    for (const callback of this.changeListeners) callback({ document, contentChanges: [] });
    return true;
  }
  fireChange(document) {
    for (const callback of this.changeListeners) callback({ document, contentChanges: [] });
  }
  fireClose(document) {
    this.textDocuments = this.textDocuments.filter((item) => item !== document);
    for (const callback of this.closeListeners) callback(document);
  }
}

function fixture({ text = "", role = "owner", path = "src/app.js" } = {}) {
  const document = new FakeDocument(text, path);
  const workspace = new FakeWorkspace(document);
  const sentMessages = [];
  const sentUpdates = [];
  const selectionListeners = [];
  const decorationCalls = [];
  const editor = {
    document,
    selections: [{ anchor: { line: 0, character: 0 }, active: { line: 0, character: 0 }, isEmpty: true }],
    setDecorations(type, options) { decorationCalls.push({ type, options }); }
  };
  let connected = false;
  const vscode = {
    workspace,
    window: {
      visibleTextEditors: [editor],
      activeTextEditor: editor,
      onDidChangeTextEditorSelection(callback) {
        selectionListeners.push(callback);
        return { dispose: () => selectionListeners.splice(selectionListeners.indexOf(callback), 1) };
      },
      onDidChangeActiveTextEditor() { return { dispose() {} }; },
      createTextEditorDecorationType(options) { return { options, dispose() {} }; }
    },
    ThemeColor: class ThemeColor { constructor(id) { this.id = id; } },
    OverviewRulerLane: { Right: 4 },
    WorkspaceEdit: FakeWorkspaceEdit,
    Range: class Range { constructor(...args) { this.args = args; this.start = args.slice(0, 2); this.end = args.slice(-2); } },
    EndOfLine: { LF: 1, CRLF: 2 }
  };
  const manager = new DocumentSyncManager({
    vscode,
    session: { sessionId: "session-1", participantId: "participant-1", role },
    sendMessage: (type, payload) => {
      if (!connected) return false;
      sentMessages.push({ type, payload });
      return true;
    },
    sendDocumentUpdate: async (documentId, update, sequence) => {
      if (!connected) return false;
      sentUpdates.push({ documentId, update: new Uint8Array(update), sequence });
      return true;
    },
    output: { appendLine() {} }
  });
  return {
    document, workspace, manager, sentMessages, sentUpdates, editor, selectionListeners, decorationCalls,
    fireSelection(selection) {
      editor.selections = [selection];
      for (const callback of selectionListeners) callback({ textEditor: editor, selections: [selection] });
    },
    setConnected(value) { connected = value; }
  };
}

test("opens workspace documents, applies remote Yjs sync, and sends local edits without echo", async () => {
  const env = fixture();
  env.manager.start();
  env.setConnected(true);
  env.manager.openAll();
  const entry = [...env.manager.entries.values()][0];
  assert.equal(env.sentMessages.at(-1).type, "document.open");

  const remote = new Y.Doc();
  remote.getText("content").insert(0, "shared from server");
  await env.manager.handleMessage({
    type: "document.sync.response",
    payload: {
      documentId: entry.documentId,
      stateVectorBase64: Buffer.from(Y.encodeStateVector(remote)).toString("base64"),
      updateBase64: Buffer.from(Y.encodeStateAsUpdate(remote)).toString("base64")
    }
  });
  assert.equal(env.document.getText(), "shared from server");

  env.document.text = "local edit";
  env.workspace.fireChange(env.document);
  await entry.flushPromise;
  assert.equal(env.sentUpdates.length, 1);
  const replica = new Y.Doc();
  Y.applyUpdate(replica, Y.encodeStateAsUpdate(remote));
  Y.applyUpdate(replica, env.sentUpdates[0].update);
  assert.equal(replica.getText("content").toString(), "local edit");

  const stateVector = Y.encodeStateVector(entry.ydoc);
  const peer = new Y.Doc();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(entry.ydoc));
  peer.getText("content").insert(peer.getText("content").length, " from peer");
  const incremental = Y.encodeStateAsUpdate(peer, stateVector);
  await env.manager.handleMessage({
    type: "document.update",
    payload: { documentId: entry.documentId, updateBase64: Buffer.from(incremental).toString("base64") }
  });
  await entry.applyQueue;
  assert.equal(env.document.getText(), "local edit from peer");
  assert.equal(env.sentUpdates.length, 1, "remote updates must not be echoed");
  remote.destroy();
  peer.destroy();
  replica.destroy();
  env.manager.stop();
});

test("seeds an empty shared document from the first editor's existing file", async () => {
  const env = fixture({ text: "existing local file" });
  env.manager.start();
  env.setConnected(true);
  env.manager.openAll();
  const entry = [...env.manager.entries.values()][0];
  const empty = new Y.Doc();
  await env.manager.handleMessage({
    type: "document.sync.response",
    payload: { documentId: entry.documentId, stateVectorBase64: "AA==",
      updateBase64: Buffer.from(Y.encodeStateAsUpdate(empty)).toString("base64") }
  });
  await entry.flushPromise;
  assert.equal(entry.text.toString(), "existing local file");
  assert.equal(env.sentUpdates.length, 1);
  env.manager.stop();
  empty.destroy();
});

test("viewer receives remote content and local edits are reverted without sending writes", async () => {
  const env = fixture({ role: "viewer" });
  env.manager.start();
  env.setConnected(true);
  env.manager.openAll();
  const entry = [...env.manager.entries.values()][0];
  const remote = new Y.Doc();
  remote.getText("content").insert(0, "read only content");
  await env.manager.handleMessage({
    type: "document.sync.response",
    payload: { documentId: entry.documentId, stateVectorBase64: "AA==",
      updateBase64: Buffer.from(Y.encodeStateAsUpdate(remote)).toString("base64") }
  });
  assert.equal(env.document.getText(), "read only content");
  env.document.text = "attempted edit";
  env.workspace.fireChange(env.document);
  await entry.applyQueue;
  assert.equal(env.document.getText(), "read only content");
  assert.equal(env.sentUpdates.length, 0);
  remote.destroy();
  env.manager.stop();
});

test("applies a verified chunked sync transfer and closes document subscriptions", async () => {
  const env = fixture();
  env.manager.start();
  env.setConnected(true);
  env.manager.openAll();
  const entry = [...env.manager.entries.values()][0];
  const remote = new Y.Doc();
  remote.getText("content").insert(0, "large document via chunks");
  await env.manager.handleTransfer({
    documentId: entry.documentId,
    bytes: Y.encodeStateAsUpdate(remote),
    syncStateVectorBase64: Buffer.from(Y.encodeStateVector(remote)).toString("base64")
  });
  assert.equal(env.document.getText(), "large document via chunks");
  env.workspace.fireClose(env.document);
  assert.ok(env.sentMessages.some((message) => message.type === "document.close"));
  assert.equal(env.manager.entries.size, 0);
  remote.destroy();
  env.manager.stop();
});

test("reconnect sync recomputes local updates missing from the server state vector", async () => {
  const env = fixture();
  env.manager.start();
  env.setConnected(true);
  env.manager.openAll();
  const entry = [...env.manager.entries.values()][0];
  const empty = new Y.Doc();
  const emptyVector = Buffer.from(Y.encodeStateVector(empty)).toString("base64");
  const emptyUpdate = Buffer.from(Y.encodeStateAsUpdate(empty)).toString("base64");
  await env.manager.handleMessage({
    type: "document.sync.response",
    payload: { documentId: entry.documentId, stateVectorBase64: emptyVector, updateBase64: emptyUpdate }
  });

  env.setConnected(false);
  env.document.text = "offline edit";
  env.workspace.fireChange(env.document);
  assert.equal(env.sentUpdates.length, 0);

  env.setConnected(true);
  env.manager.openAll();
  await env.manager.handleMessage({
    type: "document.sync.response",
    payload: { documentId: entry.documentId, stateVectorBase64: emptyVector, updateBase64: emptyUpdate }
  });
  assert.equal(env.sentUpdates.length, 1);
  const serverReplica = new Y.Doc();
  Y.applyUpdate(serverReplica, env.sentUpdates[0].update);
  assert.equal(serverReplica.getText("content").toString(), "offline edit");
  env.manager.stop();
  empty.destroy();
  serverReplica.destroy();
});

test("preserves each editor's line ending convention while sharing normalized text", async () => {
  const env = fixture();
  env.document.eol = 2;
  env.manager.start();
  env.setConnected(true);
  env.manager.openAll();
  const entry = [...env.manager.entries.values()][0];
  const remote = new Y.Doc();
  remote.getText("content").insert(0, "first line\nsecond line");
  await env.manager.handleMessage({
    type: "document.sync.response",
    payload: {
      documentId: entry.documentId,
      stateVectorBase64: Buffer.from(Y.encodeStateVector(remote)).toString("base64"),
      updateBase64: Buffer.from(Y.encodeStateAsUpdate(remote)).toString("base64")
    }
  });
  assert.equal(env.document.getText(), "first line\r\nsecond line");
  env.document.text = "first line\r\nsecond line\r\nthird line";
  env.workspace.fireChange(env.document);
  await entry.flushPromise;
  assert.equal(entry.text.toString(), "first line\nsecond line\nthird line");
  remote.destroy();
  env.manager.stop();
});

test("does not synchronize secrets, credentials, or generated dependency files", () => {
  for (const path of [".env.local", ".ssh/id_ed25519", "secrets/token.txt", "node_modules/pkg/index.js", "config/service-account.json"]) {
    const env = fixture({ path });
    env.manager.start();
    assert.equal(env.manager.entries.size, 0, path + " must be excluded");
    env.manager.stop();
  }
  const safe = fixture({ path: "src/app.js" });
  safe.manager.start();
  assert.equal(safe.manager.entries.size, 1);
  safe.manager.stop();
});


test("shares local cursor and selection positions with a throttled awareness message", async () => {
  const env = fixture({ text: "first line\nsecond line" });
  env.manager.start();
  env.setConnected(true);
  env.manager.openAll();
  const entry = [...env.manager.entries.values()][0];
  await env.manager.handleMessage({
    type: "document.sync.response",
    payload: { documentId: entry.documentId, stateVectorBase64: "AA==",
      updateBase64: Buffer.from(Y.encodeStateAsUpdate(new Y.Doc())).toString("base64") }
  });
  env.fireSelection({
    anchor: { line: 0, character: 2 },
    active: { line: 1, character: 5 },
    isEmpty: false
  });
  await new Promise((resolve) => setTimeout(resolve, 80));
  const awareness = env.sentMessages.filter((message) => message.type === "document.awareness").at(-1);
  assert.ok(awareness);
  assert.deepEqual(awareness.payload.state.cursor, { line: 1, character: 5 });
  assert.deepEqual(awareness.payload.state.selection, {
    anchorLine: 0, anchorCharacter: 2, activeLine: 1, activeCharacter: 5
  });
  env.manager.stop();
});

test("renders remote cursor and selection decorations and clears them on awareness leave", async () => {
  const env = fixture({ text: "first line\nsecond line" });
  env.manager.start();
  env.setConnected(true);
  env.manager.openAll();
  const entry = [...env.manager.entries.values()][0];
  const empty = new Y.Doc();
  await env.manager.handleMessage({
    type: "document.sync.response",
    payload: { documentId: entry.documentId, stateVectorBase64: "AA==",
      updateBase64: Buffer.from(Y.encodeStateAsUpdate(empty)).toString("base64") }
  });
  const state = {
    active: true,
    cursor: { line: 1, character: 4 },
    selection: { anchorLine: 0, anchorCharacter: 1, activeLine: 1, activeCharacter: 4 }
  };
  await env.manager.handleMessage({
    type: "document.awareness",
    senderId: "participant-remote",
    payload: { documentId: entry.documentId, state, displayName: "Remote Dev" }
  });
  assert.equal(env.manager.remoteAwareness.get(entry.documentId).get("participant-remote").displayName, "Remote Dev");
  assert.ok(env.decorationCalls.some((call) => call.options.length === 1));
  const decorationCount = env.decorationCalls.length;
  await env.manager.handleMessage({
    type: "document.awareness",
    senderId: "participant-remote",
    payload: { documentId: entry.documentId, state: { active: false } }
  });
  assert.equal(env.manager.remoteAwareness.has(entry.documentId), false);
  assert.ok(env.decorationCalls.length > decorationCount);
  assert.ok(env.decorationCalls.slice(-2).every((call) => call.options.length === 0));
  empty.destroy();
  env.manager.stop();
});
