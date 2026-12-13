import { createHash, timingSafeEqual } from "node:crypto";

export const MAX_TRANSFER_BYTES = 16 * 1024 * 1024;
export const MAX_CHUNK_BYTES = 48 * 1024;
export const DEFAULT_TRANSFER_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_ACTIVE_TRANSFERS = 2;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SHA256 = /^[a-f0-9]{64}$/i;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function fail(message) { throw new TypeError(message); }

function decodeChunk(value, expectedBytes) {
  if (typeof value !== "string" || value.length === 0 || !BASE64.test(value)) {
    fail("Chunk must be canonical base64.");
  }
  const bytes = Buffer.from(value, "base64");
  if (bytes.byteLength !== expectedBytes || bytes.toString("base64") !== value) {
    fail("Chunk length or base64 encoding is invalid.");
  }
  return bytes;
}

export class DocumentTransferAssembler {
  #transfers = new Map();
  #closed = false;
  #reservedBytes = 0;

  constructor({
    maxTransferBytes = MAX_TRANSFER_BYTES,
    maxChunkBytes = MAX_CHUNK_BYTES,
    maxActiveTransfers = DEFAULT_MAX_ACTIVE_TRANSFERS,
    timeoutMs = DEFAULT_TRANSFER_TIMEOUT_MS
  } = {}) {
    for (const [name, value] of Object.entries({ maxTransferBytes, maxChunkBytes, maxActiveTransfers, timeoutMs })) {
      if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`${name} must be a positive safe integer.`);
    }
    if (maxTransferBytes > MAX_TRANSFER_BYTES || maxChunkBytes > MAX_CHUNK_BYTES) {
      throw new RangeError("Transfer limits cannot exceed platform safety ceilings.");
    }
    this.limits = { maxTransferBytes, maxChunkBytes, maxActiveTransfers, timeoutMs };
  }

  get activeCount() { return this.#transfers.size; }
  get reservedBytes() { return this.#reservedBytes; }

  start({ transferId, documentId, totalBytes, chunkSize, sha256 }) {
    if (this.#closed) throw new Error("Transfer assembler is closed.");
    if (typeof transferId !== "string" || !UUID.test(transferId)) fail("transferId must be a UUID.");
    if (typeof documentId !== "string" || !IDENTIFIER.test(documentId)) fail("documentId is invalid.");
    if (!Number.isSafeInteger(totalBytes) || totalBytes < 1 || totalBytes > this.limits.maxTransferBytes) {
      throw new RangeError("Transfer byte length is outside configured limits.");
    }
    if (!Number.isSafeInteger(chunkSize) || chunkSize < 1 || chunkSize > this.limits.maxChunkBytes) {
      throw new RangeError("Chunk size is outside configured limits.");
    }
    if (typeof sha256 !== "string" || !SHA256.test(sha256)) fail("sha256 must be a hex SHA-256 digest.");
    const digest = Buffer.from(sha256, "hex");
    const existing = this.#transfers.get(transferId);
    if (existing) {
      const sameDeclaration = existing.documentId === documentId &&
        existing.totalBytes === totalBytes && existing.chunkSize === chunkSize &&
        timingSafeEqual(existing.digest, digest);
      if (!sameDeclaration) fail("transferId is already active with a different declaration.");
      // A sender may restart the complete start/chunk/complete sequence after
      // an uncertain send or a transient persistence failure. Preserve the
      // existing reservation and let identical chunks be replayed safely.
      if (existing.timer) clearTimeout(existing.timer);
      existing.timer = setTimeout(() => this.#drop(transferId), this.limits.timeoutMs);
      existing.timer.unref?.();
      return Object.freeze({ transferId, documentId, totalChunks: existing.totalChunks,
        chunkSize, totalBytes, resumed: true, receivedChunks: existing.chunks.size,
        completed: existing.completed });
    }
    if (this.#transfers.size >= this.limits.maxActiveTransfers) throw new RangeError("Active transfer limit reached.");
    if (this.#reservedBytes + totalBytes > this.limits.maxTransferBytes) {
      throw new RangeError("Aggregate transfer memory limit reached.");
    }

    const totalChunks = Math.ceil(totalBytes / chunkSize);
    const transfer = {
      transferId, documentId, totalBytes, chunkSize, totalChunks,
      digest, chunks: new Map(), receivedBytes: 0, timer: null,
      completed: false
    };
    transfer.timer = setTimeout(() => this.#drop(transferId), this.limits.timeoutMs);
    transfer.timer.unref?.();
    this.#transfers.set(transferId, transfer);
    this.#reservedBytes += totalBytes;
    return Object.freeze({ transferId, documentId, totalChunks, chunkSize, totalBytes,
      resumed: false, receivedChunks: 0, completed: false });
  }

  addChunk({ transferId, documentId, chunkIndex, dataBase64 }) {
    const transfer = this.#get(transferId, documentId);
    if (!Number.isSafeInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= transfer.totalChunks) {
      fail("chunkIndex is outside the transfer.");
    }
    const expectedBytes = chunkIndex === transfer.totalChunks - 1
      ? transfer.totalBytes - chunkIndex * transfer.chunkSize : transfer.chunkSize;
    const bytes = decodeChunk(dataBase64, expectedBytes);
    const previous = transfer.chunks.get(chunkIndex);
    if (previous) {
      if (!previous.equals(bytes)) fail("Conflicting duplicate chunk.");
      if (transfer.timer) {
        clearTimeout(transfer.timer);
        transfer.timer = setTimeout(() => this.#drop(transferId), this.limits.timeoutMs);
        transfer.timer.unref?.();
      }
      return Object.freeze({ accepted: true, duplicate: true, receivedChunks: transfer.chunks.size });
    }
    if (transfer.completed) fail("A completed transfer cannot accept new chunks.");
    clearTimeout(transfer.timer);
    transfer.timer = setTimeout(() => this.#drop(transferId), this.limits.timeoutMs);
    transfer.timer.unref?.();
    transfer.chunks.set(chunkIndex, bytes);
    transfer.receivedBytes += bytes.byteLength;
    return Object.freeze({ accepted: true, duplicate: false, receivedChunks: transfer.chunks.size });
  }

  complete({ transferId, documentId }) {
    const transfer = this.#get(transferId, documentId);
    if (transfer.chunks.size !== transfer.totalChunks || transfer.receivedBytes !== transfer.totalBytes) {
      throw new Error("Transfer is incomplete.");
    }
    const payload = Buffer.concat(Array.from({ length: transfer.totalChunks }, (_, index) => transfer.chunks.get(index)), transfer.totalBytes);
    const actual = createHash("sha256").update(payload).digest();
    if (!timingSafeEqual(actual, transfer.digest)) {
      this.#drop(transferId);
      throw new Error("Transfer checksum mismatch.");
    }
    // Keep the verified payload and its memory reservation until the caller
    // confirms durable persistence with commit(). A failed storage attempt can
    // call retry() to re-arm bounded expiry before attempting complete() again.
    clearTimeout(transfer.timer);
    transfer.timer = null;
    transfer.completed = true;
    return new Uint8Array(payload);
  }

  retry({ transferId, documentId }) {
    const transfer = this.#get(transferId, documentId);
    if (!transfer.completed) fail("Only a completed transfer can be retried.");
    clearTimeout(transfer.timer);
    transfer.timer = setTimeout(() => this.#drop(transferId), this.limits.timeoutMs);
    transfer.timer.unref?.();
    return transfer.totalBytes;
  }

  commit({ transferId, documentId }) {
    const transfer = this.#get(transferId, documentId);
    if (transfer.chunks.size !== transfer.totalChunks || transfer.receivedBytes !== transfer.totalBytes) {
      throw new Error("Transfer is incomplete.");
    }
    this.#drop(transferId);
    return transfer.totalBytes;
  }

  abort({ transferId, documentId }) {
    const transfer = this.#get(transferId, documentId);
    this.#drop(transferId);
    return transfer.totalBytes;
  }

  abortDocument(documentId) {
    for (const [id, transfer] of this.#transfers) {
      if (transfer.documentId === documentId) this.#drop(id);
    }
  }

  close() {
    this.#closed = true;
    for (const id of this.#transfers.keys()) this.#drop(id);
  }

  #get(transferId, documentId) {
    if (this.#closed) throw new Error("Transfer assembler is closed.");
    const transfer = this.#transfers.get(transferId);
    if (!transfer || transfer.documentId !== documentId) throw new Error("Unknown transfer or document mismatch.");
    return transfer;
  }

  #drop(transferId) {
    const transfer = this.#transfers.get(transferId);
    if (!transfer) return;
    clearTimeout(transfer.timer);
    this.#reservedBytes -= transfer.totalBytes;
    this.#transfers.delete(transferId);
  }
}
