const { createHash, timingSafeEqual } = require("node:crypto");

const MAX_TRANSFER_BYTES = 16 * 1024 * 1024;
const MAX_CHUNK_BYTES = 48 * 1024;
const MAX_STATE_VECTOR_BYTES = 64 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

class DocumentTransferReceiver {
  constructor({ timeoutMs = 30_000, maxActiveTransfers = 2 } = {}) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new RangeError("timeoutMs must be positive.");
    if (!Number.isSafeInteger(maxActiveTransfers) || maxActiveTransfers < 1 || maxActiveTransfers > 2) {
      throw new RangeError("maxActiveTransfers must be between 1 and 2.");
    }
    this.timeoutMs = timeoutMs;
    this.maxActiveTransfers = maxActiveTransfers;
    this.transfers = new Map();
    this.reservedBytes = 0;
    this.closed = false;
  }

  get activeCount() { return this.transfers.size; }

  start(payload) {
    this.assertOpen();
    if (!payload || !UUID.test(payload.transferId ?? "")) throw new TypeError("Invalid transfer ID.");
    if (!IDENTIFIER.test(payload.documentId ?? "")) throw new TypeError("Invalid document ID.");
    if (!Number.isSafeInteger(payload.totalBytes) || payload.totalBytes < 1 || payload.totalBytes > MAX_TRANSFER_BYTES) {
      throw new RangeError("Transfer size exceeds the supported limit.");
    }
    if (!Number.isSafeInteger(payload.chunkSize) || payload.chunkSize < 1 || payload.chunkSize > MAX_CHUNK_BYTES) {
      throw new RangeError("Transfer chunk size exceeds the supported limit.");
    }
    if (typeof payload.sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(payload.sha256)) {
      throw new TypeError("Invalid transfer checksum.");
    }
    if (payload.syncStateVectorBase64 !== undefined) {
      const vector = payload.syncStateVectorBase64;
      if (typeof vector !== "string" || vector.length === 0 || !BASE64.test(vector) ||
          Buffer.from(vector, "base64").byteLength > MAX_STATE_VECTOR_BYTES ||
          Buffer.from(vector, "base64").toString("base64") !== vector) {
        throw new TypeError("Invalid synchronization state vector.");
      }
    }
    if (this.transfers.has(payload.transferId)) throw new Error("Transfer is already active.");
    if (this.transfers.size >= this.maxActiveTransfers || this.reservedBytes + payload.totalBytes > MAX_TRANSFER_BYTES) {
      throw new RangeError("Concurrent transfer memory limit reached.");
    }
    const totalChunks = Math.ceil(payload.totalBytes / payload.chunkSize);
    const transfer = {
      transferId: payload.transferId,
      documentId: payload.documentId,
      totalBytes: payload.totalBytes,
      chunkSize: payload.chunkSize,
      totalChunks,
      digest: Buffer.from(payload.sha256, "hex"),
      syncStateVectorBase64: payload.syncStateVectorBase64,
      chunks: new Map(),
      receivedBytes: 0,
      timer: null
    };
    this.transfers.set(transfer.transferId, transfer);
    this.reservedBytes += transfer.totalBytes;
    this.refreshTimeout(transfer);
    return { transferId: transfer.transferId, totalChunks };
  }

  addChunk(payload) {
    this.assertOpen();
    const transfer = this.get(payload.transferId, payload.documentId);
    if (!Number.isSafeInteger(payload.chunkIndex) || payload.chunkIndex < 0 || payload.chunkIndex >= transfer.totalChunks) {
      throw new RangeError("Chunk index is outside the transfer.");
    }
    const expected = payload.chunkIndex === transfer.totalChunks - 1
      ? transfer.totalBytes - payload.chunkIndex * transfer.chunkSize : transfer.chunkSize;
    if (typeof payload.dataBase64 !== "string" || !BASE64.test(payload.dataBase64)) {
      throw new TypeError("Chunk must be canonical base64.");
    }
    const bytes = Buffer.from(payload.dataBase64, "base64");
    if (bytes.byteLength !== expected || bytes.toString("base64") !== payload.dataBase64) {
      throw new RangeError("Chunk length or encoding is invalid.");
    }
    this.refreshTimeout(transfer);
    const previous = transfer.chunks.get(payload.chunkIndex);
    if (previous) {
      if (!previous.equals(bytes)) throw new Error("Conflicting duplicate chunk.");
      return { duplicate: true, receivedChunks: transfer.chunks.size };
    }
    transfer.chunks.set(payload.chunkIndex, bytes);
    transfer.receivedBytes += bytes.byteLength;
    return { duplicate: false, receivedChunks: transfer.chunks.size };
  }

  complete(payload) {
    const transfer = this.get(payload.transferId, payload.documentId);
    if (transfer.chunks.size !== transfer.totalChunks || transfer.receivedBytes !== transfer.totalBytes) {
      throw new Error("Transfer is incomplete.");
    }
    const bytes = Buffer.concat(
      Array.from({ length: transfer.totalChunks }, (_, index) => transfer.chunks.get(index)),
      transfer.totalBytes
    );
    const actual = createHash("sha256").update(bytes).digest();
    if (!timingSafeEqual(actual, transfer.digest)) {
      this.drop(transfer.transferId);
      throw new Error("Transfer checksum mismatch.");
    }
    this.drop(transfer.transferId);
    return {
      transferId: transfer.transferId,
      documentId: transfer.documentId,
      bytes,
      syncStateVectorBase64: transfer.syncStateVectorBase64
    };
  }

  abort(payload) {
    const transfer = this.get(payload.transferId, payload.documentId);
    this.drop(transfer.transferId);
  }

  abortDocument(documentId) {
    for (const [id, transfer] of this.transfers) {
      if (transfer.documentId === documentId) this.drop(id);
    }
  }

  close() {
    this.closed = true;
    for (const id of this.transfers.keys()) this.drop(id);
  }

  assertOpen() {
    if (this.closed) throw new Error("Transfer receiver is closed.");
  }

  get(transferId, documentId) {
    this.assertOpen();
    const transfer = this.transfers.get(transferId);
    if (!transfer || transfer.documentId !== documentId) throw new Error("Unknown transfer or document mismatch.");
    return transfer;
  }

  refreshTimeout(transfer) {
    clearTimeout(transfer.timer);
    transfer.timer = setTimeout(() => this.drop(transfer.transferId), this.timeoutMs);
    transfer.timer.unref?.();
  }

  drop(transferId) {
    const transfer = this.transfers.get(transferId);
    if (!transfer) return;
    clearTimeout(transfer.timer);
    this.reservedBytes -= transfer.totalBytes;
    this.transfers.delete(transferId);
  }
}

module.exports = { DocumentTransferReceiver };
