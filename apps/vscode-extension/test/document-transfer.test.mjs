import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { DocumentTransferReceiver } = require("../src/document-transfer.js");

function fixture(bytes = Buffer.from("a large collaborative document payload")) {
  const chunkSize = 8;
  return {
    bytes,
    chunkSize,
    transferId: randomUUID(),
    documentId: "workspace-document",
    sha256: createHash("sha256").update(bytes).digest("hex")
  };
}

function start(receiver, f, extra = {}) {
  return receiver.start({
    transferId: f.transferId,
    documentId: f.documentId,
    totalBytes: f.bytes.length,
    chunkSize: f.chunkSize,
    sha256: f.sha256,
    ...extra
  });
}

function sendChunk(receiver, f, index) {
  const chunk = f.bytes.subarray(index * f.chunkSize, (index + 1) * f.chunkSize);
  return receiver.addChunk({
    transferId: f.transferId,
    documentId: f.documentId,
    chunkIndex: index,
    dataBase64: chunk.toString("base64")
  });
}

test("assembles out-of-order chunks and preserves sync state vector metadata", () => {
  const receiver = new DocumentTransferReceiver();
  const f = fixture();
  start(receiver, f, { syncStateVectorBase64: "AQ==" });
  const count = Math.ceil(f.bytes.length / f.chunkSize);
  for (const index of [...Array(count).keys()].reverse()) sendChunk(receiver, f, index);
  const result = receiver.complete(f);
  assert.deepEqual(result.bytes, f.bytes);
  assert.equal(result.syncStateVectorBase64, "AQ==");
  assert.equal(receiver.activeCount, 0);
  assert.equal(receiver.reservedBytes, 0);
  receiver.close();
});

test("identical chunk retries are idempotent and conflicting retries fail", () => {
  const receiver = new DocumentTransferReceiver();
  const f = fixture();
  start(receiver, f);
  assert.equal(sendChunk(receiver, f, 0).duplicate, false);
  assert.equal(sendChunk(receiver, f, 0).duplicate, true);
  assert.throws(() => receiver.addChunk({
    transferId: f.transferId,
    documentId: f.documentId,
    chunkIndex: 0,
    dataBase64: Buffer.from("different").subarray(0, 8).toString("base64")
  }), /Conflicting/);
  receiver.close();
});

test("rejects malformed chunks, document mismatches, and checksum failures", () => {
  const receiver = new DocumentTransferReceiver();
  const f = fixture();
  start(receiver, f);
  assert.throws(() => receiver.addChunk({
    transferId: f.transferId, documentId: "other-document", chunkIndex: 0, dataBase64: "YQ=="
  }), /Unknown transfer/);
  assert.throws(() => receiver.addChunk({
    transferId: f.transferId, documentId: f.documentId, chunkIndex: 0, dataBase64: "not base64!"
  }), /canonical base64/);
  const wrong = { ...f, sha256: "0".repeat(64) };
  receiver.close();
  const checksumReceiver = new DocumentTransferReceiver();
  start(checksumReceiver, wrong);
  for (let index = 0; index < Math.ceil(f.bytes.length / f.chunkSize); index += 1) sendChunk(checksumReceiver, f, index);
  assert.throws(() => checksumReceiver.complete(f), /checksum/);
  assert.equal(checksumReceiver.reservedBytes, 0);
  checksumReceiver.close();
});

test("enforces transfer memory limits and cleans up on document close", () => {
  const receiver = new DocumentTransferReceiver({ maxActiveTransfers: 1 });
  const first = fixture();
  const second = fixture();
  start(receiver, first);
  assert.throws(() => start(receiver, second), /memory limit/);
  receiver.abortDocument(first.documentId);
  assert.equal(receiver.activeCount, 0);
  assert.equal(receiver.reservedBytes, 0);
  receiver.close();
});

test("expires inactive transfers and rejects use after close", async () => {
  const receiver = new DocumentTransferReceiver({ timeoutMs: 10 });
  const f = fixture();
  start(receiver, f);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(receiver.activeCount, 0);
  assert.equal(receiver.reservedBytes, 0);
  receiver.close();
  assert.throws(() => start(receiver, f), /closed/);
});
