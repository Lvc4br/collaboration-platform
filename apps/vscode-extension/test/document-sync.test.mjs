import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const Y = require("yjs");
const { DocumentSyncManager } = require("../src/document-sync.js");
const { DocumentRecoveryStore } = require("../src/document-recovery-store.js");
const { MAX_PENDING_BYTES } = require("../src/document-recovery-store.js");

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
  get lineCount() { return this.text.split(/\r\n|\n|\r/).length; }
  lineAt(line) { return { text: this.text.split(/\r\n|\n|\r/)[line] ?? "" }; }
  positionAt(offset) {
    const lines = this.text.slice(0, offset).split(/\r\n|\n|\r/);
    return { line: lines.length - 1, character: lines.at(-1).length };
  }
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

function fixture({ text = "", role = "owner", path = "src/app.js", recoveryStore } = {}) {
  const document = new FakeDocument(text, path);
  const workspace = new FakeWorkspace(document);
  const sentMessages = [];
  const sentUpdates = [];
  let connected = false;
  const editor = {
    document,
    selection: { anchor: { line: 0, character: 0 }, active: { line: 0, character: 0 } },
    selections: [{ anchor: { line: 0, character: 0 }, active: { line: 0, character: 0 } }],
    decorations: new Map(),
    setDecorations(decoration, ranges) { this.decorations.set(decoration, ranges); }
  };
  const selectionListeners = [];
  const visibleListeners = [];
  const vscode = {
    workspace,
    window: {
      visibleTextEditors: [editor],
      onDidChangeTextEditorSelection(callback) {
        selectionListeners.push(callback);
        return { dispose: () => selectionListeners.splice(selectionListeners.indexOf(callback), 1) };
      },
      onDidChangeVisibleTextEditors(callback) {
        visibleListeners.push(callback);
        return { dispose: () => visibleListeners.splice(visibleListeners.indexOf(callback), 1) };
      },
      createTextEditorDecorationType(options) {
        return { options, disposed: false, dispose() { this.disposed = true; } };
      }
    },
    Position: class Position { constructor(line, character) { this.line = line; this.character = character; } },
    OverviewRulerLane: { Right: 4 },
    WorkspaceEdit: FakeWorkspaceEdit,
    Range: class Range { constructor(start, end) { this.start = start; this.end = end; } },
    EndOfLine: { LF: 1, CRLF: 2 }
  };
  const manager = new DocumentSyncManager({
    vscode,
    session: { sessionId: "session-1", participantId: "participant-1", role },
    recoveryStore,
    sendMessage: (type, payload) => {
      if (!connected) return false;
      sentMessages.push({ type, payload });
      return true;
    },
    sendDocumentUpdate: async (documentId, update, sequence, operationId) => {
      if (!connected) return false;
      sentUpdates.push({ documentId, update: new Uint8Array(update), sequence, operationId });
      return true;
    },
    output: { appendLine() {} }
  });
  return {
    document, workspace, manager, sentMessages, sentUpdates,
    editor, vscode,
    fireSelection(selection = editor.selection) {
      editor.selection = selection;
      editor.selections = [selection];
      for (const callback of selectionListeners) callback({ textEditor: editor, selections: [selection] });
    },
    setConnected(value) { connected = value; },
    isConnected() { return connected; }
  };
}



test("keeps an oversized state-vector diff unsynchronized instead of queueing an unpersistable transfer", async () => {
  const env = fixture();
  env.manager.start();
  const entry = [...env.manager.entries.values()][0];
  const server = new Y.Doc();
  const oversizedText = "x".repeat(MAX_PENDING_BYTES + 32);
  entry.text.insert(0, oversizedText);
  entry.document.text = oversizedText;
  entry.initialized = true;
  entry.serverStateVector = Y.encodeStateVector(server);

  await env.manager.finishSync(entry);

  assert.equal(entry.synced, false, "the document must not be marked synchronized");
  assert.equal(entry.retryBlocked, true, "automatic transfer remains blocked");
  assert.equal(entry.pendingUpdates.length, 0, "no operation larger than the journal limit is queued");
  assert.equal(entry.text.toString(), oversizedText, "the in-memory editor state remains intact");
  env.manager.stop();
  server.destroy();
});

test("does not discard pending operation IDs when the recovery byte limit is reached", async () => {
  const persisted = new Map();
  const recoveryStore = {
    async load() { return []; },
    async appendOperation(sessionId, documentId, operation) {
      const current = [...persisted.values()].reduce((total, item) => total + item.bytes.byteLength, 0);
      if (!persisted.has(operation.operationId) && current + operation.bytes.byteLength > MAX_PENDING_BYTES) {
        throw new RangeError("recovery capacity reached");
      }
      persisted.set(operation.operationId, { ...operation, bytes: new Uint8Array(operation.bytes) });
    }
  };
  const env = fixture({ recoveryStore });
  env.manager.start();
  const entry = [...env.manager.entries.values()][0];
  await entry.recoveryReady;

  const first = new Uint8Array(MAX_PENDING_BYTES);
  const second = new Uint8Array([1, 2, 3]);
  env.manager.queueLocalUpdate(entry, first);
  await entry.persistenceQueue;
  const firstId = entry.pendingUpdates[0].operationId;
  env.manager.queueLocalUpdate(entry, second);
  await entry.persistenceQueue;
  const secondId = entry.pendingUpdates[1].operationId;

  assert.deepEqual(entry.pendingUpdates.map((item) => item.operationId), [firstId, secondId]);
  assert.equal(entry.pendingUpdates.length, 2, "the in-memory queue must retain the original operation");
  assert.equal(persisted.size, 1, "the durable journal keeps its valid prefix");
  assert.equal(entry.retryBlocked, true, "network sync pauses when the durable limit is exceeded");
  assert.ok(entry.persistenceError, "the failed append is surfaced as a persistence error");

  const server = new Y.Doc();
  entry.initialized = true;
  entry.serverStateVector = Y.encodeStateVector(server);
  await env.manager.finishSync(entry);
  assert.equal(entry.synced, false, "a later sync handshake must not clear the recovery-capacity block");
  assert.equal(entry.retryBlocked, true);
  server.destroy();
  env.manager.stop();
});

test("keeps a regular file inside the canonical workspace shareable", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "collaboration-workspace-contained-"));
  const workspaceRoot = path.join(root, "workspace");
  const filePath = path.join(workspaceRoot, "src", "app.js");
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, "workspace content");

  const env = fixture({ path: "src/app.js" });
  env.workspace.workspaceFolders[0].uri.fsPath = workspaceRoot;
  env.document.uri.fsPath = filePath;
  env.workspace.asRelativePath = (uri) => path.relative(workspaceRoot, uri.fsPath);

  try {
    env.manager.start();
    assert.equal(env.manager.entries.size, 1);
    assert.equal([...env.manager.entries.values()][0].path, "src/app.js");
  } finally {
    env.manager.stop();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("does not share a workspace symlink that resolves outside the workspace", { skip: process.platform === "win32" }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "collaboration-workspace-symlink-"));
  const workspaceRoot = path.join(root, "workspace");
  const outsideRoot = path.join(root, "outside");
  const target = path.join(outsideRoot, "private.txt");
  const link = path.join(workspaceRoot, "linked-private.txt");
  await fs.mkdir(workspaceRoot, { recursive: true });
  await fs.mkdir(outsideRoot, { recursive: true });
  await fs.writeFile(target, "private content");
  await fs.symlink(target, link);

  const env = fixture({ path: "linked-private.txt" });
  env.workspace.workspaceFolders[0].uri.fsPath = workspaceRoot;
  env.document.uri.fsPath = link;
  env.workspace.asRelativePath = (uri) => path.relative(workspaceRoot, uri.fsPath);

  try {
    env.manager.start();
    assert.equal(env.manager.entries.size, 0);
    assert.equal(env.sentMessages.some((message) => message.type === "document.open"), false);
  } finally {
    env.manager.stop();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("does not share a workspace hard link to an external file", { skip: process.platform === "win32" }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "collaboration-workspace-hardlink-"));
  const workspaceRoot = path.join(root, "workspace");
  const outsideRoot = path.join(root, "outside");
  const target = path.join(outsideRoot, "private.txt");
  const hardLink = path.join(workspaceRoot, "linked-private.txt");
  await fs.mkdir(workspaceRoot, { recursive: true });
  await fs.mkdir(outsideRoot, { recursive: true });
  await fs.writeFile(target, "private content");
  await fs.link(target, hardLink);

  const env = fixture({ path: "linked-private.txt" });
  env.workspace.workspaceFolders[0].uri.fsPath = workspaceRoot;
  env.document.uri.fsPath = hardLink;
  env.workspace.asRelativePath = (uri) => path.relative(workspaceRoot, uri.fsPath);

  try {
    env.manager.start();
    assert.equal(env.manager.entries.size, 0);
    assert.equal(env.sentMessages.some((message) => message.type === "document.open"), false);
  } finally {
    env.manager.stop();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("does not share multi-root documents when workspace folder names collide", () => {
  const env = fixture({ path: "src/app.js" });
  const firstFolder = env.workspace.workspaceFolders[0];
  const secondFolder = { name: firstFolder.name, uri: { fsPath: "/workspace-two" } };
  env.workspace.workspaceFolders.push(secondFolder);
  env.workspace.getWorkspaceFolder = (uri) =>
    uri.fsPath.startsWith("/workspace-two/") ? secondFolder : firstFolder;
  env.document.uri.fsPath = "/workspace-two/src/app.js";
  env.workspace.asRelativePath = (uri) => uri.fsPath.replace("/workspace-two/", "");

  try {
    env.manager.start();
    assert.equal(env.manager.entries.size, 0);
  } finally {
    env.manager.stop();
  }
});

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

test("persists a reconstructed reconnect diff before attempting network delivery", async () => {
  const storagePath = await fs.mkdtemp(path.join(os.tmpdir(), "collaboration-reconnect-durable-"));
  const recoveryStore = new DocumentRecoveryStore({ storagePath });
  const env = fixture({ recoveryStore });
  const empty = new Y.Doc();
  let observedDurableBeforeSend = false;
  try {
    env.setConnected(true);
    env.manager.start();
    const entry = [...env.manager.entries.values()][0];
    await entry.recoveryReady;

    // Simulate an already initialized local Yjs document whose state is ahead
    // of the server, without a local editor-change event in this process.
    entry.text.insert(0, "local state reconstructed after reconnect");
    entry.initialized = true;
    entry.serverStateVector = Y.encodeStateVector(empty);
    env.manager.sendDocumentUpdate = async (documentId) => {
      const durable = await recoveryStore.load("session-1", documentId);
      observedDurableBeforeSend = durable.length === 1;
      return false;
    };

    await env.manager.finishSync(entry);

    assert.equal(observedDurableBeforeSend, true,
      "the reconstructed operation must be durable before the network send starts");
    assert.equal(entry.pendingUpdates.length, 1,
      "a rejected send keeps the reconstructed operation pending");
    assert.equal((await recoveryStore.load("session-1", entry.documentId)).length, 1,
      "the recovery journal retains the exact operation for retry");
  } finally {
    env.manager.stop();
    empty.destroy();
    await fs.rm(storagePath, { recursive: true, force: true });
  }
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
  await entry.flushPromise;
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

test("shares local cursor and selection and renders remote collaborator decorations", async () => {
  const env = fixture({ text: "hello world" });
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
  empty.destroy();
  env.sentMessages.length = 0;
  env.fireSelection({
    anchor: { line: 0, character: 1 },
    active: { line: 0, character: 4 },
    isEmpty: false
  });
  await new Promise((resolve) => setTimeout(resolve, 70));
  const awareness = env.sentMessages.filter((message) => message.type === "document.awareness").at(-1);
  assert.deepEqual(awareness.payload.state.cursor, { line: 0, character: 4 });
  assert.deepEqual(awareness.payload.state.selection, {
    anchorLine: 0, anchorCharacter: 1, activeLine: 0, activeCharacter: 4
  });
  assert.equal(typeof awareness.payload.state.relative.cursor, "string");

  env.manager.setParticipants([{ id: "peer-1", displayName: "Alice" }]);
  await env.manager.handleMessage({
    type: "document.awareness",
    senderId: "peer-1",
    payload: {
      documentId: entry.documentId,
      state: {
        cursor: { line: 0, character: 7 },
        selection: { anchorLine: 0, anchorCharacter: 5, activeLine: 0, activeCharacter: 7 }
      }
    }
  });
  assert.ok(entry.remoteAwareness.has("peer-1"));
  const decoration = env.manager.decorations.get("peer-1");
  assert.ok(decoration.options.after.contentText.includes("Alice"));
  assert.equal(env.editor.decorations.get(decoration).length, 2);

  env.manager.setParticipants([]);
  assert.equal(entry.remoteAwareness.size, 0);
  assert.equal(decoration.disposed, true);
  env.manager.stop();
});


test("encodes Yjs relative cursor anchors and keeps remote cursors attached through concurrent insertions", async () => {
  const env = fixture({ text: "hello world" });
  env.manager.start();
  env.setConnected(true);
  env.manager.openAll();
  const entry = [...env.manager.entries.values()][0];
  const initial = new Y.Doc();
  initial.getText("content").insert(0, "hello world");
  await env.manager.handleMessage({
    type: "document.sync.response",
    payload: {
      documentId: entry.documentId,
      stateVectorBase64: Buffer.from(Y.encodeStateVector(initial)).toString("base64"),
      updateBase64: Buffer.from(Y.encodeStateAsUpdate(initial)).toString("base64")
    }
  });

  env.fireSelection({
    anchor: { line: 0, character: 2 },
    active: { line: 0, character: 6 },
    isEmpty: false
  });
  await new Promise((resolve) => setTimeout(resolve, 70));
  const sent = env.sentMessages.filter((message) => message.type === "document.awareness").at(-1);
  assert.equal(typeof sent.payload.state.relative.cursor, "string");
  const decoded = Y.decodeRelativePosition(Buffer.from(sent.payload.state.relative.cursor, "base64"));
  const absolute = Y.createAbsolutePositionFromRelativePosition(decoded, entry.ydoc);
  assert.equal(absolute.index, 6);

  const cursorRelative = Buffer.from(Y.encodeRelativePosition(
    Y.createRelativePositionFromTypeIndex(entry.text, 6)
  )).toString("base64");
  const anchorRelative = Buffer.from(Y.encodeRelativePosition(
    Y.createRelativePositionFromTypeIndex(entry.text, 2)
  )).toString("base64");
  await env.manager.handleMessage({
    type: "document.awareness",
    senderId: "peer-relative",
    payload: {
      documentId: entry.documentId,
      state: {
        cursor: { line: 0, character: 6 },
        selection: { anchorLine: 0, anchorCharacter: 2, activeLine: 0, activeCharacter: 6 },
        relative: { cursor: cursorRelative, anchor: anchorRelative, active: cursorRelative }
      }
    }
  });
  const decoration = env.manager.decorations.get("peer-relative");
  const before = env.editor.decorations.get(decoration).at(-1);
  assert.equal(before.start.character, 6);

  const peer = new Y.Doc();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(entry.ydoc));
  peer.getText("content").insert(0, "X");
  const incremental = Y.encodeStateAsUpdate(peer, Y.encodeStateVector(entry.ydoc));
  await env.manager.handleMessage({
    type: "document.update",
    payload: { documentId: entry.documentId, updateBase64: Buffer.from(incremental).toString("base64") }
  });
  await entry.applyQueue;
  const after = env.editor.decorations.get(decoration).at(-1);
  assert.equal(entry.text.toString(), "Xhello world");
  assert.equal(after.start.character, 7);

  initial.destroy();
  peer.destroy();
  env.manager.stop();
});


test("presence cursor sharing is limited to documents accepted by workspace sharing policy", () => {
  const allowed = fixture({ path: "src/app.js" });
  allowed.manager.start();
  assert.equal(allowed.manager.isDocumentShared(allowed.document.uri.toString()), true);
  assert.equal(allowed.manager.isDocumentShared("file:///workspace/.env"), false);
  allowed.manager.stop();

  const secret = fixture({ path: ".env" });
  secret.manager.start();
  assert.equal(secret.manager.isDocumentShared(secret.document.uri.toString()), false);
  secret.manager.stop();
});

test("pending document updates are retained until ACK and reuse the operation ID on retry", async () => {
  const env = fixture();
  env.manager.start();
  env.manager.openAll();
  const entry = [...env.manager.entries.values()][0];
  const empty = new Y.Doc();
  await env.manager.handleMessage({
    type: "document.sync.response",
    payload: {
      documentId: entry.documentId,
      stateVectorBase64: Buffer.from(Y.encodeStateVector(empty)).toString("base64"),
      updateBase64: Buffer.from(Y.encodeStateAsUpdate(empty)).toString("base64")
    }
  });

  const attempts = [];
  env.manager.sendDocumentUpdate = async (documentId, update, sequence, operationId) => {
    attempts.push({ documentId, update: new Uint8Array(update), sequence, operationId });
    return attempts.length > 1;
  };
  env.document.text = "awaiting durable commit";
  env.workspace.fireChange(env.document);
  await entry.flushPromise;
  assert.equal(entry.pendingUpdates.length, 1, "a send without ACK must not clear the queue");
  const firstOperationId = entry.pendingUpdates[0].operationId;
  assert.match(firstOperationId, /^[0-9a-f-]{36}$/i);

  await env.manager.flushPending(entry);
  assert.equal(attempts.length, 2);
  assert.equal(attempts[1].operationId, firstOperationId, "retry must reuse the original idempotency key");
  assert.equal(entry.pendingUpdates.length, 0, "matching ACK clears the pending operation");
  env.manager.stop();
  empty.destroy();
});


test("replays the same operation idempotently when the server committed an update but its ACK was lost", async () => {
  const storagePath = await fs.mkdtemp(path.join(os.tmpdir(), "collaboration-ambiguous-ack-"));
  const recoveryStore = new DocumentRecoveryStore({ storagePath });
  const server = new Y.Doc();
  let first;
  let second;
  try {
    first = fixture({ recoveryStore });
    first.setConnected(true);
    first.manager.start();
    first.manager.openAll();
    const firstEntry = [...first.manager.entries.values()][0];
    await firstEntry.recoveryReady;
    await first.manager.handleMessage({
      type: "document.sync.response",
      payload: {
        documentId: firstEntry.documentId,
        stateVectorBase64: Buffer.from(Y.encodeStateVector(server)).toString("base64"),
        updateBase64: Buffer.from(Y.encodeStateAsUpdate(server)).toString("base64")
      }
    });

    first.manager.sendDocumentUpdate = async (documentId, update, sequence, operationId) => {
      first.sentUpdates.push({ documentId, update: new Uint8Array(update), sequence, operationId });
      // Simulate durable server acceptance followed by a lost ACK/connection.
      Y.applyUpdate(server, update);
      return false;
    };
    first.document.text = "accepted before disconnect";
    first.workspace.fireChange(first.document);
    await firstEntry.persistenceQueue;
    await firstEntry.flushPromise;
    assert.equal(firstEntry.pendingUpdates.length, 1);
    const operationId = firstEntry.pendingUpdates[0].operationId;
    assert.equal(first.sentUpdates[0].operationId, operationId);
    first.manager.stop();

    second = fixture({ text: "accepted before disconnect", recoveryStore });
    second.setConnected(true);
    second.manager.start();
    second.manager.openAll();
    const restored = [...second.manager.entries.values()][0];
    await restored.recoveryReady;
    await second.manager.handleMessage({
      type: "document.sync.response",
      payload: {
        documentId: restored.documentId,
        stateVectorBase64: Buffer.from(Y.encodeStateVector(server)).toString("base64"),
        updateBase64: Buffer.from(Y.encodeStateAsUpdate(server)).toString("base64")
      }
    });
    await restored.flushPromise;

    assert.equal(second.sentUpdates.length, 1);
    assert.equal(second.sentUpdates[0].operationId, operationId, "replay must preserve the original idempotency key");
    assert.equal(server.getText("content").toString(), "accepted before disconnect");
    assert.equal(restored.text.toString(), "accepted before disconnect");
    assert.equal(restored.pendingUpdates.length, 0);
    assert.deepEqual(await recoveryStore.load("session-1", restored.documentId), []);
  } finally {
    first?.manager.stop();
    second?.manager.stop();
    server.destroy();
    await fs.rm(storagePath, { recursive: true, force: true });
  }
});

test("imports an exported journal, restores its Yjs update, and replays the original operation ID until ACK", async () => {
  const storagePath = await fs.mkdtemp(path.join(os.tmpdir(), "collaboration-import-replay-"));
  const recoveryStore = new DocumentRecoveryStore({ storagePath });
  const sourceDoc = new Y.Doc();
  let env;
  try {
    sourceDoc.getText("content").insert(0, "recovered from archive");
    const update = Y.encodeStateAsUpdate(sourceDoc);
    const operationId = randomUUID();
    const archive = {
      schemaVersion: 1,
      journals: [{
        sessionId: "session-1",
        documentId: "src/shared.js",
        operations: [{ operationId, updateBase64: Buffer.from(update).toString("base64") }]
      }]
    };
    await recoveryStore.importJournal(archive, "session-1", "src/shared.js");

    env = fixture({ text: "", path: "src/shared.js", recoveryStore });
    env.setConnected(true);
    env.manager.start();
    env.manager.openAll();
    const entry = [...env.manager.entries.values()][0];
    await entry.recoveryReady;
    assert.equal(entry.text.toString(), "recovered from archive");
    assert.equal(entry.pendingUpdates.length, 1);
    assert.equal(entry.pendingUpdates[0].operationId, operationId);

    const serverDoc = new Y.Doc();
    const attempts = [];
    env.manager.sendDocumentUpdate = async (documentId, bytes, sequence, sentOperationId) => {
      attempts.push({ documentId, bytes: new Uint8Array(bytes), sequence, operationId: sentOperationId });
      Y.applyUpdate(serverDoc, bytes);
      return attempts.length > 1;
    };
    await env.manager.handleMessage({
      type: "document.sync.response",
      payload: {
        documentId: entry.documentId,
        stateVectorBase64: Buffer.from(Y.encodeStateVector(serverDoc)).toString("base64"),
        updateBase64: Buffer.from(Y.encodeStateAsUpdate(serverDoc)).toString("base64")
      }
    });
    await entry.flushPromise;
    assert.equal(entry.pendingUpdates.length, 1, "a lost ACK must retain the imported operation");
    assert.equal(attempts[0].operationId, operationId);

    await env.manager.flushPending(entry);
    assert.equal(attempts.length, 2);
    assert.equal(attempts[1].operationId, operationId, "replay must preserve the archive's idempotency key");
    assert.equal(serverDoc.getText("content").toString(), "recovered from archive");
    assert.deepEqual(await recoveryStore.load("session-1", entry.documentId), []);
    serverDoc.destroy();
  } finally {
    env?.manager.stop();
    sourceDoc.destroy();
    await fs.rm(storagePath, { recursive: true, force: true });
  }
});

test("restores pending Yjs updates after Extension Host restart and clears the journal only after ACK", async () => {
  const storagePath = await fs.mkdtemp(path.join(os.tmpdir(), "collaboration-sync-recovery-"));
  const recoveryStore = new DocumentRecoveryStore({ storagePath });
  const empty = new Y.Doc();
  let first;
  let second;
  try {
    first = fixture({ recoveryStore });
    first.setConnected(true);
    first.manager.start();
    first.manager.openAll();
    const firstEntry = [...first.manager.entries.values()][0];
    await firstEntry.recoveryReady;
    await first.manager.handleMessage({
      type: "document.sync.response",
      payload: {
        documentId: firstEntry.documentId,
        stateVectorBase64: Buffer.from(Y.encodeStateVector(empty)).toString("base64"),
        updateBase64: Buffer.from(Y.encodeStateAsUpdate(empty)).toString("base64")
      }
    });

    first.manager.sendDocumentUpdate = async () => false;
    first.document.text = "edit survives host restart";
    first.workspace.fireChange(first.document);
    await firstEntry.persistenceQueue;
    await firstEntry.flushPromise;
    assert.equal(firstEntry.pendingUpdates.length, 1);
    const savedOperationId = firstEntry.pendingUpdates[0].operationId;
    assert.equal((await recoveryStore.load("session-1", firstEntry.documentId))[0].operationId, savedOperationId);
    first.manager.stop();

    second = fixture({ text: "edit survives host restart", recoveryStore });
    second.setConnected(true);
    second.manager.start();
    second.manager.openAll();
    const restoredEntry = [...second.manager.entries.values()][0];
    await restoredEntry.recoveryReady;
    assert.equal(restoredEntry.pendingUpdates.length, 1);
    assert.equal(restoredEntry.pendingUpdates[0].operationId, savedOperationId);
    assert.equal(restoredEntry.text.toString(), "edit survives host restart");

    await second.manager.handleMessage({
      type: "document.sync.response",
      payload: {
        documentId: restoredEntry.documentId,
        stateVectorBase64: Buffer.from(Y.encodeStateVector(empty)).toString("base64"),
        updateBase64: Buffer.from(Y.encodeStateAsUpdate(empty)).toString("base64")
      }
    });
    await restoredEntry.flushPromise;
    assert.equal(restoredEntry.pendingUpdates.length, 0);
    assert.deepEqual(await recoveryStore.load("session-1", restoredEntry.documentId), []);
  } finally {
    first?.manager.stop();
    second?.manager.stop();
    empty.destroy();
    await fs.rm(storagePath, { recursive: true, force: true });
  }
});


test("recovery barrier waits for edits queued while an earlier disk write is pending", async () => {
  let releaseFirstSave;
  let markFirstSaveStarted;
  const firstSaveStarted = new Promise((resolve) => { markFirstSaveStarted = resolve; });
  const firstSave = new Promise((resolve) => { releaseFirstSave = resolve; });
  const saved = [];
  let saveCount = 0;
  const recoveryStore = {
    async load() { return []; },
    async save(sessionId, documentId, operations) {
      saveCount += 1;
      if (saveCount === 1) {
        markFirstSaveStarted();
        await firstSave;
      }
      saved.push(operations.map((operation) => operation.operationId));
    }
  };
  const env = fixture({ recoveryStore });
  env.manager.start();
  const entry = [...env.manager.entries.values()][0];
  await entry.recoveryReady;

  env.document.text = "first local edit";
  env.workspace.fireChange(env.document);
  await firstSaveStarted;
  const barrier = env.manager.flushRecovery();

  env.document.text = "second local edit";
  env.workspace.fireChange(env.document);
  releaseFirstSave();
  await barrier;

  assert.equal(saveCount, 2, "the second queued write must also complete");
  assert.equal(saved.at(-1).length, 2, "the final journal must include both pending operations");
  assert.equal(entry.persistenceError, null);
  env.manager.stop();
});

test("recovery barrier waits for an in-flight ACK and the journal update after a document closes", async () => {
  const storagePath = await fs.mkdtemp(path.join(os.tmpdir(), "collaboration-ack-shutdown-"));
  const recoveryStore = new DocumentRecoveryStore({ storagePath });
  let releaseAck;
  let markSendStarted;
  const ack = new Promise((resolve) => { releaseAck = resolve; });
  const sendStarted = new Promise((resolve) => { markSendStarted = resolve; });
  const env = fixture({ recoveryStore });
  try {
    env.manager.start();
    env.manager.openAll();
    const entry = [...env.manager.entries.values()][0];
    const empty = new Y.Doc();
    await env.manager.handleMessage({
      type: "document.sync.response",
      payload: {
        documentId: entry.documentId,
        stateVectorBase64: Buffer.from(Y.encodeStateVector(empty)).toString("base64"),
        updateBase64: Buffer.from(Y.encodeStateAsUpdate(empty)).toString("base64")
      }
    });
    env.manager.sendDocumentUpdate = async () => {
      markSendStarted();
      return ack;
    };

    env.document.text = "commit must be journaled after ACK";
    env.workspace.fireChange(env.document);
    await sendStarted;
    assert.equal((await recoveryStore.load("session-1", entry.documentId)).length, 1);

    env.workspace.fireClose(env.document);
    let barrierFinished = false;
    const barrier = env.manager.flushRecovery().then(() => { barrierFinished = true; });
    await Promise.resolve();
    assert.equal(barrierFinished, false, "barrier must wait for the in-flight server confirmation");

    releaseAck(true);
    await barrier;
    assert.equal(barrierFinished, true);
    assert.deepEqual(await recoveryStore.load("session-1", entry.documentId), [],
      "journal is cleared only after the successful ACK and subsequent save");
    empty.destroy();
  } finally {
    releaseAck?.(false);
    env.manager.stop();
    await fs.rm(storagePath, { recursive: true, force: true });
  }
});

test("a negative ACK leaves the pending operation in the recovery journal", async () => {
  const storagePath = await fs.mkdtemp(path.join(os.tmpdir(), "collaboration-negative-ack-"));
  const recoveryStore = new DocumentRecoveryStore({ storagePath });
  const env = fixture({ recoveryStore });
  try {
    env.manager.start();
    env.manager.openAll();
    const entry = [...env.manager.entries.values()][0];
    const empty = new Y.Doc();
    await env.manager.handleMessage({
      type: "document.sync.response",
      payload: {
        documentId: entry.documentId,
        stateVectorBase64: Buffer.from(Y.encodeStateVector(empty)).toString("base64"),
        updateBase64: Buffer.from(Y.encodeStateAsUpdate(empty)).toString("base64")
      }
    });
    env.manager.sendDocumentUpdate = async () => false;
    env.document.text = "keep until confirmed";
    env.workspace.fireChange(env.document);
    await entry.flushPromise;
    await env.manager.flushRecovery();
    assert.equal(entry.pendingUpdates.length, 1);
    assert.equal((await recoveryStore.load("session-1", entry.documentId)).length, 1);
    empty.destroy();
  } finally {
    env.manager.stop();
    await fs.rm(storagePath, { recursive: true, force: true });
  }
});

test("recovery barrier rejects when the journal cannot be persisted", async () => {
  const recoveryStore = {
    async load() { return []; },
    async save() { throw new Error("disk unavailable"); }
  };
  const env = fixture({ recoveryStore });
  env.manager.start();
  const entry = [...env.manager.entries.values()][0];
  await entry.recoveryReady;
  env.document.text = "must not be lost";
  env.workspace.fireChange(env.document);
  await assert.rejects(env.manager.flushRecovery(), /disk unavailable/);
  assert.equal(entry.pendingUpdates.length, 1);
  env.manager.stop();
});


test("recovery barrier waits for a pending journal write after its document is closed", async () => {
  let releaseSave;
  let markSaveStarted;
  const saveStarted = new Promise((resolve) => { markSaveStarted = resolve; });
  const blockedSave = new Promise((resolve) => { releaseSave = resolve; });
  let persisted = false;
  const recoveryStore = {
    async load() { return []; },
    async save() {
      markSaveStarted();
      await blockedSave;
      persisted = true;
    }
  };
  const env = fixture({ recoveryStore });
  env.manager.start();
  env.document.text = "closed document edit";
  env.workspace.fireChange(env.document);
  await saveStarted;

  env.workspace.fireClose(env.document);
  assert.equal(env.manager.entries.size, 0, "closed documents leave the active sync map");

  let barrierFinished = false;
  const barrier = env.manager.flushRecovery().then(() => { barrierFinished = true; });
  await Promise.resolve();
  assert.equal(barrierFinished, false, "the barrier must include the closed document's outstanding write");

  releaseSave();
  await barrier;
  assert.equal(persisted, true);
  assert.equal(barrierFinished, true);
  env.manager.stop();
});


test("automatically retries an ACK timeout while the transport remains connected", async () => {
  const env = fixture();
  env.setConnected(true);
  env.manager.retryBaseMs = 10;
  env.manager.retryMaxMs = 20;
  env.manager.start();
  env.manager.openAll();
  const entry = [...env.manager.entries.values()][0];
  const empty = new Y.Doc();
  await env.manager.handleMessage({
    type: "document.sync.response",
    payload: {
      documentId: entry.documentId,
      stateVectorBase64: Buffer.from(Y.encodeStateVector(empty)).toString("base64"),
      updateBase64: Buffer.from(Y.encodeStateAsUpdate(empty)).toString("base64")
    }
  });

  const attempts = [];
  let resolveSecondAttempt;
  const secondAttempt = new Promise(resolve => { resolveSecondAttempt = resolve; });
  env.manager.sendDocumentUpdate = async (documentId, update, sequence, operationId) => {
    attempts.push({ documentId, sequence, operationId });
    if (attempts.length > 1) resolveSecondAttempt();
    return attempts.length > 1;
  };
  env.document.text = "retry without another edit";
  env.workspace.fireChange(env.document);
  let retryTimeout;
  await Promise.race([secondAttempt, new Promise((_, reject) => {
    retryTimeout = setTimeout(() => reject(new Error("automatic retry timed out")), 1000);
  })]);
  clearTimeout(retryTimeout);
  await entry.flushPromise;
  assert.equal(attempts.length, 2, "an unacknowledged operation should retry automatically");
  assert.equal(env.isConnected(), true, "the transport remains connected throughout the retry");
  assert.equal(attempts[0].operationId, attempts[1].operationId, "the retry must keep the idempotency key");
  assert.equal(entry.pendingUpdates.length, 0);
  assert.equal(entry.retryTimer, null);
  env.manager.stop();
  empty.destroy();
});

test("stale operation errors block automatic retry until a fresh document sync", async () => {
  const env = fixture();
  env.manager.retryBaseMs = 10;
  env.manager.retryMaxMs = 20;
  env.manager.start();
  env.manager.openAll();
  const entry = [...env.manager.entries.values()][0];
  const empty = new Y.Doc();
  const syncPayload = {
    documentId: entry.documentId,
    stateVectorBase64: Buffer.from(Y.encodeStateVector(empty)).toString("base64"),
    updateBase64: Buffer.from(Y.encodeStateAsUpdate(empty)).toString("base64")
  };
  await env.manager.handleMessage({ type: "document.sync.response", payload: syncPayload });

  let attempts = 0;
  env.manager.sendDocumentUpdate = async () => { attempts += 1; return false; };
  env.document.text = "stale local operation";
  env.workspace.fireChange(env.document);
  await entry.flushPromise;
  const operationId = entry.pendingUpdates[0].operationId;
  await env.manager.handleMessage({ type: "protocol.error", payload: {
    code: "DOCUMENT_STALE", message: "A newer document version exists.", operationId
  } });
  assert.equal(entry.retryBlocked, true);
  assert.equal(entry.synced, false);
  assert.equal(entry.retryTimer, null);
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(attempts, 1, "stale content must not be replayed without synchronization");

  await env.manager.handleMessage({ type: "document.sync.response", payload: syncPayload });
  assert.equal(entry.retryBlocked, false);
  assert.equal(attempts, 2, "a fresh server state allows the preserved operation to be retried");
  env.manager.stop();
  empty.destroy();
});


test("resumes a preserved pending update when the participant regains editor role", async () => {
  const env = fixture();
  env.manager.retryBaseMs = 10;
  env.manager.retryMaxMs = 20;
  env.manager.start();
  env.manager.openAll();
  const entry = [...env.manager.entries.values()][0];
  const empty = new Y.Doc();
  await env.manager.handleMessage({
    type: "document.sync.response",
    payload: {
      documentId: entry.documentId,
      stateVectorBase64: Buffer.from(Y.encodeStateVector(empty)).toString("base64"),
      updateBase64: Buffer.from(Y.encodeStateAsUpdate(empty)).toString("base64")
    }
  });
  let attempts = 0;
  env.manager.sendDocumentUpdate = async () => { attempts += 1; return attempts > 1; };
  env.document.text = "edit waits for editor permission";
  env.workspace.fireChange(env.document);
  await entry.flushPromise;
  assert.equal(attempts, 1);
  assert.ok(entry.retryTimer);
  await env.manager.handleMessage({ type: "protocol.error", payload: {
    code: "READ_ONLY", message: "Participant is now read-only.",
    operationId: entry.pendingUpdates[0].operationId
  } });
  assert.equal(entry.retryBlocked, true);

  env.manager.setSession({ ...env.manager.session, role: "viewer" });
  assert.equal(entry.retryTimer, null, "viewer role cancels background retries");
  env.manager.setSession({ ...env.manager.session, role: "editor" });
  await entry.flushPromise;
  assert.equal(attempts, 2, "restored editor role resumes the pending operation");
  assert.equal(entry.pendingUpdates.length, 0);
  env.manager.stop();
  empty.destroy();
});


test("flushPendingAndVerify reports operations that did not receive a durable ACK", async () => {
  const storagePath = await fs.mkdtemp(path.join(os.tmpdir(), "collaboration-leave-pending-"));
  const recoveryStore = new DocumentRecoveryStore({ storagePath });
  const env = fixture({ recoveryStore });
  try {
    env.setConnected(true);
    env.manager.start();
    env.manager.openAll();
    const entry = [...env.manager.entries.values()][0];
    await entry.recoveryReady;
    const empty = new Y.Doc();
    await env.manager.handleMessage({
      type: "document.sync.response",
      payload: {
        documentId: entry.documentId,
        stateVectorBase64: Buffer.from(Y.encodeStateVector(empty)).toString("base64"),
        updateBase64: Buffer.from(Y.encodeStateAsUpdate(empty)).toString("base64")
      }
    });
    env.manager.sendDocumentUpdate = async () => false;
    env.document.text = "must remain in local recovery";
    env.workspace.fireChange(env.document);
    await entry.flushPromise;
    assert.equal(await env.manager.flushPendingAndVerify(), 1);
    const archive = await recoveryStore.exportAll();
    assert.equal(archive.journals[0].operations.length, 1);
    env.manager.stop();
    empty.destroy();
  } finally {
    env.manager.stop();
    await fs.rm(storagePath, { recursive: true, force: true });
  }
});

test("pending operation count includes journals for documents that were closed", async () => {
  const storagePath = await fs.mkdtemp(path.join(os.tmpdir(), "collaboration-closed-pending-"));
  const recoveryStore = new DocumentRecoveryStore({ storagePath });
  const env = fixture({ recoveryStore });
  try {
    env.setConnected(true);
    env.manager.start();
    env.manager.openAll();
    const entry = [...env.manager.entries.values()][0];
    await entry.recoveryReady;
    const empty = new Y.Doc();
    await env.manager.handleMessage({
      type: "document.sync.response",
      payload: {
        documentId: entry.documentId,
        stateVectorBase64: Buffer.from(Y.encodeStateVector(empty)).toString("base64"),
        updateBase64: Buffer.from(Y.encodeStateAsUpdate(empty)).toString("base64")
      }
    });
    env.manager.sendDocumentUpdate = async () => false;
    env.document.text = "closed document still has pending edits";
    env.workspace.fireChange(env.document);
    await entry.flushPromise;
    env.workspace.fireClose(env.document);
    assert.equal(env.manager.entries.size, 0);
    assert.equal(await env.manager.getPendingOperationCount(), 1);
    env.manager.stop();
    empty.destroy();
  } finally {
    env.manager.stop();
    await fs.rm(storagePath, { recursive: true, force: true });
  }
});


test("offline transition pauses retry timers and reconnect resumes the preserved operation", async () => {
  const env = fixture();
  env.manager.retryBaseMs = 10;
  env.manager.retryMaxMs = 20;
  env.setConnected(true);
  env.manager.start();
  env.manager.openAll();
  const entry = [...env.manager.entries.values()][0];
  const empty = new Y.Doc();
  const sync = async () => env.manager.handleMessage({
    type: "document.sync.response",
    payload: {
      documentId: entry.documentId,
      stateVectorBase64: Buffer.from(Y.encodeStateVector(empty)).toString("base64"),
      updateBase64: Buffer.from(Y.encodeStateAsUpdate(empty)).toString("base64")
    }
  });
  await sync();
  let attempts = 0;
  env.manager.sendDocumentUpdate = async () => { attempts += 1; return attempts > 1; };
  env.document.text = "retry after reconnect";
  env.workspace.fireChange(env.document);
  await entry.flushPromise;
  assert.equal(attempts, 1);
  assert.ok(entry.retryTimer);

  env.manager.setConnectionAvailable(false);
  assert.equal(entry.synced, false);
  assert.equal(entry.retryTimer, null);
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(attempts, 1, "offline recovery must not repeatedly send over a closed socket");

  env.manager.setConnectionAvailable(true);
  env.manager.openAll();
  await sync();
  assert.equal(attempts, 2);
  assert.equal(entry.pendingUpdates.length, 0);
  env.manager.stop();
  empty.destroy();
});


test("flushPendingAndVerify succeeds when every pending operation receives its ACK", async () => {
  const storagePath = await fs.mkdtemp(path.join(os.tmpdir(), "collaboration-leave-acked-"));
  const recoveryStore = new DocumentRecoveryStore({ storagePath });
  const env = fixture({ recoveryStore });
  try {
    env.setConnected(true);
    env.manager.start();
    env.manager.openAll();
    const entry = [...env.manager.entries.values()][0];
    await entry.recoveryReady;
    const empty = new Y.Doc();
    await env.manager.handleMessage({
      type: "document.sync.response",
      payload: {
        documentId: entry.documentId,
        stateVectorBase64: Buffer.from(Y.encodeStateVector(empty)).toString("base64"),
        updateBase64: Buffer.from(Y.encodeStateAsUpdate(empty)).toString("base64")
      }
    });
    env.document.text = "acknowledged before leave";
    env.workspace.fireChange(env.document);
    await entry.flushPromise;
    assert.equal(await env.manager.flushPendingAndVerify(), 0);
    assert.equal((await recoveryStore.exportAll()).journals.length, 0);
    env.manager.stop();
    empty.destroy();
  } finally {
    env.manager.stop();
    await fs.rm(storagePath, { recursive: true, force: true });
  }
});

test("merges local edits made during asynchronous recovery restore without dropping restored operation IDs", async () => {
  let releaseLoad;
  let markLoadStarted;
  const loadStarted = new Promise((resolve) => { markLoadStarted = resolve; });
  const blockedLoad = new Promise((resolve) => { releaseLoad = resolve; });
  let savedOperations = [];
  const recoveredDocument = new Y.Doc();
  recoveredDocument.getText("content").insert(0, "previously saved edit");
  const recoveredBytes = Y.encodeStateAsUpdate(recoveredDocument);
  const recoveredOperationId = "123e4567-e89b-42d3-a456-426614174000";
  const recoveryStore = {
    async load() {
      markLoadStarted();
      await blockedLoad;
      return [{ operationId: recoveredOperationId, bytes: new Uint8Array(recoveredBytes) }];
    },
    async save(sessionId, documentId, operations) {
      savedOperations = operations.map((operation) => ({
        operationId: operation.operationId,
        bytes: new Uint8Array(operation.bytes)
      }));
    }
  };
  const env = fixture({ recoveryStore });
  try {
    env.manager.start();
    const entry = [...env.manager.entries.values()][0];
    await loadStarted;

    // The user continues editing while the existing recovery journal is loading.
    env.document.text = "new edit during restore";
    env.workspace.fireChange(env.document);
    const locallyQueuedId = entry.pendingUpdates[0].operationId;
    assert.ok(locallyQueuedId, "the concurrent local edit receives its own idempotency key");

    releaseLoad();
    await entry.recoveryReady;
    await env.manager.flushRecovery();

    assert.deepEqual(
      entry.pendingUpdates.map((operation) => operation.operationId),
      [recoveredOperationId, locallyQueuedId],
      "restored operations must remain ahead of edits queued during restore"
    );
    assert.deepEqual(
      savedOperations.map((operation) => operation.operationId),
      [recoveredOperationId, locallyQueuedId],
      "the durable journal must contain both operation IDs"
    );
    assert.equal(entry.text.toString().includes("previously saved edit"), true);
    assert.equal(entry.text.toString().includes("new edit during restore"), true);
  } finally {
    releaseLoad?.();
    env.manager.stop();
    recoveredDocument.destroy();
  }
});

test("retries the same operation when durable ACK persistence temporarily fails", async () => {
  const storagePath = await fs.mkdtemp(path.join(os.tmpdir(), "collaboration-ack-write-retry-"));
  const recoveryStore = new DocumentRecoveryStore({ storagePath });
  const persistAck = recoveryStore.acknowledgeOperation.bind(recoveryStore);
  let ackAttempts = 0;
  recoveryStore.acknowledgeOperation = async (...args) => {
    ackAttempts += 1;
    if (ackAttempts === 1) throw new Error("temporary disk failure");
    return persistAck(...args);
  };
  const env = fixture({ recoveryStore });
  const empty = new Y.Doc();
  const sentOperationIds = [];
  try {
    env.setConnected(true);
    env.manager.retryBaseMs = 10;
    env.manager.retryMaxMs = 20;
    env.manager.start();
    env.manager.openAll();
    const entry = [...env.manager.entries.values()][0];
    await entry.recoveryReady;
    await env.manager.handleMessage({
      type: "document.sync.response",
      payload: {
        documentId: entry.documentId,
        stateVectorBase64: Buffer.from(Y.encodeStateVector(empty)).toString("base64"),
        updateBase64: Buffer.from(Y.encodeStateAsUpdate(empty)).toString("base64")
      }
    });
    env.manager.sendDocumentUpdate = async (documentId, bytes, sequence, operationId) => {
      sentOperationIds.push(operationId);
      assert.equal((await recoveryStore.load("session-1", documentId)).length, 1,
        "the operation must be durable before each network send");
      return true;
    };

    env.document.text = "retry ACK persistence without losing the operation";
    env.workspace.fireChange(env.document);
    await entry.flushPromise;
    assert.equal(entry.pendingUpdates.length, 1);
    assert.equal((await recoveryStore.load("session-1", entry.documentId)).length, 1);
    assert.ok(entry.retryTimer, "a transient ACK persistence failure schedules a retry");

    const deadline = Date.now() + 1000;
    while (entry.pendingUpdates.length > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(ackAttempts, 2);
    assert.equal(sentOperationIds.length, 2);
    assert.equal(sentOperationIds[0], sentOperationIds[1],
      "the retry must reuse the original operation ID for server-side deduplication");
    assert.equal(entry.pendingUpdates.length, 0);
    assert.deepEqual(await recoveryStore.load("session-1", entry.documentId), []);
  } finally {
    env.manager.stop();
    empty.destroy();
    await fs.rm(storagePath, { recursive: true, force: true });
  }
});
