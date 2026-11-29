import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { DocumentTransferReceiver } = require("../src/document-transfer-receiver.js");

const id = "2e9d8b90-4b3f-4d7b-9e9f-4f8f5e2c7a11";

test("VS Code transfer receiver reassembles out-of-order chunks and verifies SHA-256", () => {
  const receiver = new DocumentTransferReceiver();
  const bytes = Buffer.from("large document transfer payload");
  const chunkSize = 8;
  receiver.start({
    transferId: id, documentId: "doc-one", totalBytes: bytes.length,
    chunkSize, sha256: createHash("sha256").update(bytes).digest("hex")
  });
  const chunks = [];
  for (let offset = 0, chunkIndex = 0; offset < bytes.length; offset += chunkSize, chunkIndex += 1) {
    chunks.push({
      transferId: id, documentId: "doc-one", chunkIndex,
      dataBase64: bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length)).toString("base64")
    });
  }
  for (const chunk of [...chunks].reverse()) receiver.addChunk(chunk);
  const restored = receiver.complete({ transferId: id, documentId: "doc-one" });
  assert.deepEqual(Buffer.from(restored), bytes);
  assert.equal(receiver.reservedBytes, 0);
  receiver.close();
});

test("VS Code transfer receiver rejects conflicting chunks and releases reservations on close", () => {
  const receiver = new DocumentTransferReceiver();
  const bytes = Buffer.from("abcdefgh");
  receiver.start({
    transferId: id, documentId: "doc-two", totalBytes: bytes.length,
    chunkSize: 4, sha256: createHash("sha256").update(bytes).digest("hex")
  });
  const chunk = { transferId: id, documentId: "doc-two", chunkIndex: 0, dataBase64: "YWJjZA==" };
  receiver.addChunk(chunk);
  assert.throws(() => receiver.addChunk({ ...chunk, dataBase64: "d3h5eg==" }), /Conflicting duplicate/);
  assert.equal(receiver.reservedBytes, bytes.length);
  receiver.close();
  assert.equal(receiver.reservedBytes, 0);
  assert.throws(() => receiver.start({}), /closed/);
});

test("VS Code websocket accepts bounded server transfer frames", async () => {
  const source = await readFile(new URL("../src/extension.js", import.meta.url), "utf8");
  assert.match(source, /maxPayload: 96 \* 1024/);
  assert.match(source, /document\.transfer\.start/);
  assert.match(source, /document\.transfer\.complete/);
});


test("VS Code transfer receiver expires abandoned transfers and frees reserved memory", async () => {
  const receiver = new DocumentTransferReceiver({ timeoutMs: 10 });
  const bytes = Buffer.from("expire");
  receiver.start({
    transferId: id, documentId: "doc-timeout", totalBytes: bytes.length,
    chunkSize: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex")
  });
  assert.equal(receiver.reservedBytes, bytes.length);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(receiver.reservedBytes, 0);
  assert.equal(receiver.transfers.size, 0);
  receiver.close();
});
