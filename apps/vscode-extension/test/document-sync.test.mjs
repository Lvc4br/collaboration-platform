import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const Y = require("yjs");
const { DocumentSyncController } = require("../src/document-sync.js");

function createHarness(initialText = "local text") {
  const sent = [];
  const document = {
    uri: { toString: () => "file:///workspace/example.ts" },
    isClosed: false,
    text: initialText,
    getText() { return this.text; },
    positionAt(offset) { return offset; }
  };
  class Range {
    constructor(start, end) { this.start = start; this.end = end; }
  }
  class WorkspaceEdit {
    replace(uri, range, value) { this.value = value; }
  }
  const vscode = {
    Range,
    WorkspaceEdit,
    workspace: {
      applyEdit: async (edit) => { document.text = edit.value; return true; }
    }
  };
  const controller = new DocumentSyncController({
    vscode,
    sessionId: "session-123",
    participantId: "participant-123",
    role: "owner",
    send: async (type, payload) => { sent.push({ type, payload }); return true; }
  });
  controller.open(document);
  return { controller, document, sent };
}

test("editor opens a stable session document and adopts remote Yjs text", async () => {
  const { controller, document, sent } = createHarness();
  controller.setConnected(true);
  assert.equal(sent[0].type, "document.open");
  const documentId = sent[0].payload.documentId;
  assert.match(documentId, /^doc-[a-f0-9]{32}$/);

  const remote = new Y.Doc();
  remote.getText("content").insert(0, "remote shared text");
  const updateBase64 = Buffer.from(Y.encodeStateAsUpdate(remote)).toString("base64");
  assert.equal(await controller.handleMessage({
    type: "document.sync.response",
    payload: { documentId, updateBase64 }
  }), true);
  assert.equal(document.text, "remote shared text");
  remote.destroy();
  controller.dispose();
});

test("local editor changes are encoded as Yjs updates without echoing remote changes", async () => {
  const { controller, document, sent } = createHarness("");
  controller.setConnected(true);
  const documentId = sent[0].payload.documentId;
  const remote = new Y.Doc();
  remote.getText("content").insert(0, "remote");
  await controller.handleMessage({
    type: "document.sync.response",
    payload: { documentId, updateBase64: Buffer.from(Y.encodeStateAsUpdate(remote)).toString("base64") }
  });
  const countBeforeRemoteEdit = sent.length;
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(sent.length, countBeforeRemoteEdit);

  document.text = "remote plus local";
  controller.onDocumentChanged({ document });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(sent.some((item) => item.type === "document.update"));
  remote.destroy();
  controller.dispose();
});

test("large local editor updates use bounded chunked transfer envelopes", async () => {
  const { controller, document, sent } = createHarness("");
  controller.setConnected(true);
  const documentId = sent[0].payload.documentId;
  const remote = new Y.Doc();
  await controller.handleMessage({
    type: "document.sync.response",
    payload: { documentId, updateBase64: Buffer.from(Y.encodeStateAsUpdate(remote)).toString("base64") }
  });
  document.text = "large text ".repeat(12000);
  controller.onDocumentChanged({ document });
  await new Promise((resolve) => setTimeout(resolve, 100));
  const transfer = sent.filter((item) => item.type.startsWith("document.transfer."));
  assert.equal(transfer[0].type, "document.transfer.start");
  assert.equal(transfer.at(-1).type, "document.transfer.complete");
  for (const item of transfer.filter((entry) => entry.type === "document.transfer.chunk")) {
    assert.ok(Buffer.from(item.payload.dataBase64, "base64").byteLength <= 48 * 1024);
  }
  remote.destroy();
  controller.dispose();
});


test("local edits made before the initial sync are preserved and published afterward", async () => {
  const { controller, document, sent } = createHarness("pending local edit");
  controller.setConnected(true);
  const documentId = sent[0].payload.documentId;
  document.text = "pending local edit plus typing";
  controller.onDocumentChanged({ document });
  const remote = new Y.Doc();
  remote.getText("content").insert(0, "server text");
  await controller.handleMessage({
    type: "document.sync.response",
    payload: { documentId, updateBase64: Buffer.from(Y.encodeStateAsUpdate(remote)).toString("base64") }
  });
  assert.equal(controller.documents.get(documentId).text.toString(), "pending local edit plus typing");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(sent.some((item) => item.type === "document.update"));
  remote.destroy();
  controller.dispose();
});

test("viewer sessions never publish local editor changes", async () => {
  const sent = [];
  const document = {
    uri: { toString: () => "file:///workspace/read-only.ts" },
    isClosed: false,
    text: "read only",
    getText() { return this.text; },
    positionAt(offset) { return offset; }
  };
  const controller = new DocumentSyncController({
    vscode: { Range: class {}, WorkspaceEdit: class {}, workspace: { applyEdit: async () => true } },
    sessionId: "session-123", participantId: "viewer-123", role: "viewer",
    send: async (type, payload) => { sent.push({ type, payload }); return true; }
  });
  controller.open(document);
  controller.setConnected(true);
  const documentId = sent[0].payload.documentId;
  const remote = new Y.Doc();
  await controller.handleMessage({
    type: "document.sync.response",
    payload: { documentId, updateBase64: Buffer.from(Y.encodeStateAsUpdate(remote)).toString("base64") }
  });
  const before = sent.length;
  document.text = "attempted viewer edit";
  controller.onDocumentChanged({ document });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(sent.length, before);
  remote.destroy();
  controller.dispose();
});
