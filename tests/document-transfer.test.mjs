import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { DocumentTransferAssembler } from "../packages/protocol/src/document-transfer.js";

function fixture(bytes = Buffer.from("a collaborative document larger than one frame")) {
  const chunkSize = 9;
  return { bytes, chunkSize, transferId: randomUUID(), documentId: "document-1",
    sha256: createHash("sha256").update(bytes).digest("hex") };
}
function start(assembler, f) {
  return assembler.start({ transferId: f.transferId, documentId: f.documentId,
    totalBytes: f.bytes.length, chunkSize: f.chunkSize, sha256: f.sha256 });
}
function sendAll(assembler, f, order = null) {
  const total = Math.ceil(f.bytes.length / f.chunkSize);
  for (const index of order ?? Array.from({ length: total }, (_, i) => i)) {
    const chunk = f.bytes.subarray(index * f.chunkSize, (index + 1) * f.chunkSize);
    assembler.addChunk({ transferId: f.transferId, documentId: f.documentId,
      chunkIndex: index, dataBase64: chunk.toString("base64") });
  }
}

test("reassembles chunks out of order and verifies SHA-256", () => {
  const assembler = new DocumentTransferAssembler(), f = fixture();
  start(assembler, f); sendAll(assembler, f, [2, 0, 1, 4, 3, 5]);
  assert.deepEqual(Buffer.from(assembler.complete(f)), f.bytes);
  assert.equal(assembler.activeCount, 1, "verified bytes remain reserved until durable commit");
  assert.equal(assembler.reservedBytes, f.bytes.length);
  assert.equal(assembler.commit(f), f.bytes.length);
  assert.equal(assembler.activeCount, 0); assert.equal(assembler.reservedBytes, 0);
  assembler.close();
});
test("accepts identical retries and rejects conflicting duplicate chunks", () => {
  const assembler = new DocumentTransferAssembler(), f = fixture(); start(assembler, f);
  const chunk = { transferId: f.transferId, documentId: f.documentId, chunkIndex: 0,
    dataBase64: f.bytes.subarray(0, f.chunkSize).toString("base64") };
  assert.equal(assembler.addChunk(chunk).duplicate, false);
  assert.equal(assembler.addChunk(chunk).duplicate, true);
  assert.throws(() => assembler.addChunk({ ...chunk, dataBase64: Buffer.from("different").toString("base64") }), /Conflicting/);
  assembler.close();
});
test("completed transfers remain retryable after a failed persistence attempt", () => {
  const assembler = new DocumentTransferAssembler();
  const f = fixture();
  start(assembler, f);
  sendAll(assembler, f);
  const firstAttempt = assembler.complete(f);
  firstAttempt[0] ^= 0xff;
  assembler.retry(f);
  const retry = assembler.complete(f);
  assert.deepEqual(Buffer.from(retry), f.bytes, "each retry receives an independent verified byte array");
  assert.equal(assembler.activeCount, 1);
  assert.equal(assembler.reservedBytes, f.bytes.length);
  assembler.commit(f);
  assert.equal(assembler.activeCount, 0);
  assert.equal(assembler.reservedBytes, 0);
  assert.throws(() => assembler.complete(f), /Unknown transfer/);
  assembler.close();
});

test("in-flight durable persistence is retained and failed attempts re-arm bounded expiry", async () => {
  const assembler = new DocumentTransferAssembler({ timeoutMs: 10 });
  const f = fixture();
  start(assembler, f);
  sendAll(assembler, f);
  assembler.complete(f);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(assembler.activeCount, 1, "an in-flight persistence attempt must not expire mid-commit");
  assembler.retry(f);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(assembler.activeCount, 0, "a failed attempt must eventually release its reservation");
  assert.equal(assembler.reservedBytes, 0);
  assembler.close();
});

test("keeps incomplete transfers until abort and releases reservations", () => {
  const assembler = new DocumentTransferAssembler(), f = fixture(); start(assembler, f);
  assert.throws(() => assembler.complete(f), /incomplete/);
  assert.throws(() => assembler.commit(f), /verified before/);
  assert.equal(assembler.activeCount, 1); assembler.abort(f);
  assert.equal(assembler.reservedBytes, 0); assembler.close();
});
test("rejects document mismatch, invalid indices, and malformed base64", () => {
  const assembler = new DocumentTransferAssembler(), f = fixture(); start(assembler, f);
  assert.throws(() => assembler.addChunk({ ...f, documentId: "other-document", chunkIndex: 0, dataBase64: "YQ==" }), /Unknown transfer/);
  assert.throws(() => assembler.addChunk({ ...f, chunkIndex: -1, dataBase64: "YQ==" }), /chunkIndex/);
  assert.throws(() => assembler.addChunk({ ...f, chunkIndex: 0, dataBase64: "%%%!" }), /base64/);
  assembler.close();
});
test("rejects checksum mismatch and frees reserved memory", () => {
  const assembler = new DocumentTransferAssembler(), f = fixture(); start(assembler, { ...f, sha256: "0".repeat(64) });
  sendAll(assembler, f); assert.throws(() => assembler.complete(f), /checksum/);
  assert.equal(assembler.reservedBytes, 0);
});
test("enforces transfer count and total byte limits", () => {
  const assembler = new DocumentTransferAssembler({ maxTransferBytes: 64, maxChunkBytes: 16, maxActiveTransfers: 1 });
  const f = fixture(Buffer.alloc(40, 1)); start(assembler, f);
  const second = { ...fixture(Buffer.alloc(8, 2)), chunkSize: 8 };
  assert.throws(() => start(assembler, second), /Active transfer limit/); assembler.close();
});
test("rejects oversized declarations and use after close", () => {
  const assembler = new DocumentTransferAssembler({ maxTransferBytes: 64, maxChunkBytes: 16 });
  assert.throws(() => start(assembler, fixture(Buffer.alloc(65))), /outside configured limits/);
  assembler.close(); assert.throws(() => start(assembler, fixture()), /closed/);
});

test("expires inactive transfers and releases reserved memory", async () => {
  const assembler = new DocumentTransferAssembler({ timeoutMs: 10 });
  const f = fixture();
  start(assembler, f);
  assert.equal(assembler.activeCount, 1);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(assembler.activeCount, 0);
  assert.equal(assembler.reservedBytes, 0);
  assert.throws(() => assembler.complete(f), /Unknown transfer/);
  assembler.close();
});


test("releases all transfers for a closed document without affecting other documents", () => {
  const assembler = new DocumentTransferAssembler();
  const first = fixture();
  const second = { ...fixture(), documentId: "document-2" };
  start(assembler, first);
  start(assembler, second);
  assembler.abortDocument(first.documentId);
  assert.equal(assembler.activeCount, 1);
  assert.equal(assembler.reservedBytes, second.bytes.length);
  assembler.close();
});


test("transfer timeout is refreshed by valid chunk activity", async () => {
  const assembler = new DocumentTransferAssembler({ timeoutMs: 40 });
  const f = fixture();
  start(assembler, f);
  await new Promise((resolve) => setTimeout(resolve, 25));
  const chunk = f.bytes.subarray(0, f.chunkSize);
  assembler.addChunk({ transferId: f.transferId, documentId: f.documentId, chunkIndex: 0, dataBase64: chunk.toString("base64") });
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(assembler.activeCount, 1);
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(assembler.activeCount, 0);
  assert.equal(assembler.reservedBytes, 0);
  assembler.close();
});


test("restarting an identical transfer declaration resumes the existing reservation", () => {
  const assembler = new DocumentTransferAssembler();
  const f = fixture();
  const initial = start(assembler, f);
  const firstChunk = f.bytes.subarray(0, f.chunkSize);
  assembler.addChunk({ transferId: f.transferId, documentId: f.documentId, chunkIndex: 0,
    dataBase64: firstChunk.toString("base64") });
  const resumed = start(assembler, f);
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.receivedChunks, 1);
  assert.equal(resumed.completed, false);
  assert.equal(assembler.activeCount, 1);
  assert.equal(assembler.reservedBytes, f.bytes.length);
  sendAll(assembler, f);
  assert.deepEqual(Buffer.from(assembler.complete(f)), f.bytes);
  assembler.commit(f);
  assert.equal(assembler.activeCount, 0);
  assembler.close();
});

test("full transfer replay is idempotent after a transient persistence failure", () => {
  const assembler = new DocumentTransferAssembler();
  const f = fixture();
  start(assembler, f);
  sendAll(assembler, f);
  assert.deepEqual(Buffer.from(assembler.complete(f)), f.bytes);
  assembler.retry(f);

  const resumed = start(assembler, f);
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.completed, true);
  assert.equal(resumed.receivedChunks, Math.ceil(f.bytes.length / f.chunkSize));
  for (let index = 0; index < Math.ceil(f.bytes.length / f.chunkSize); index += 1) {
    const chunk = f.bytes.subarray(index * f.chunkSize, (index + 1) * f.chunkSize);
    assert.equal(assembler.addChunk({ transferId: f.transferId, documentId: f.documentId,
      chunkIndex: index, dataBase64: chunk.toString("base64") }).duplicate, true);
  }
  assert.deepEqual(Buffer.from(assembler.complete(f)), f.bytes);
  assert.equal(assembler.reservedBytes, f.bytes.length);
  assembler.commit(f);
  assert.equal(assembler.activeCount, 0);
  assert.equal(assembler.reservedBytes, 0);
  assembler.close();
});

test("a transfer ID cannot be resumed with a different declaration", () => {
  const assembler = new DocumentTransferAssembler();
  const f = fixture();
  start(assembler, f);
  assert.throws(() => assembler.start({ transferId: f.transferId, documentId: f.documentId,
    totalBytes: f.bytes.length, chunkSize: f.chunkSize, sha256: "0".repeat(64) }), /different declaration/);
  assert.equal(assembler.activeCount, 1);
  assert.equal(assembler.reservedBytes, f.bytes.length);
  assembler.close();
});
