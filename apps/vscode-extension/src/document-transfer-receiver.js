const { createHash, timingSafeEqual } = require("node:crypto");

const MAX_TRANSFER_BYTES = 16 * 1024 * 1024;
const MAX_CHUNK_BYTES = 48 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SHA256 = /^[a-f0-9]{64}$/i;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

class DocumentTransferReceiver {
  constructor({ timeoutMs = 30_000, maxActiveTransfers = 2 } = {}) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 ||
        !Number.isSafeInteger(maxActiveTransfers) || maxActiveTransfers < 1) {
      throw new RangeError("Transfer receiver limits must be positive safe integers.");
    }
    this.timeoutMs = timeoutMs;
    this.maxActiveTransfers = maxActiveTransfers;
    this.transfers = new Map();
    this.reservedBytes = 0;
    this.closed = false;
  }

  start({ transferId, documentId, totalBytes, chunkSize, sha256 }) {
    this.assertOpen();
    if (typeof transferId !== "string" || !UUID.test(transferId)) throw new TypeError("Invalid transferId.");
    if (typeof documentId !== "string" || !IDENTIFIER.test(documentId)) throw new TypeError("Invalid documentId.");
    if (!Number.isSafeInteger(totalBytes) || totalBytes < 1 || totalBytes > MAX_TRANSFER_BYTES) {
      throw new RangeError("Transfer size is outside supported limits.");
    }
    if (!Number.isSafeInteger(chunkSize) || chunkSize < 1 || chunkSize > MAX_CHUNK_BYTES) {
      throw new RangeError("Chunk size is outside supported limits.");
    }
    if (typeof sha256 !== "string" || !SHA256.test(sha256)) throw new TypeError("Invalid SHA-256 digest.");
    if (this.transfers.has(transferId)) throw new TypeError("Transfer is already active.");
    if (this.transfers.size >= this.maxActiveTransfers || this.reservedBytes + totalBytes > MAX_TRANSFER_BYTES) {
      throw new RangeError("Transfer receiver capacity exceeded.");
    }
    const transfer = {
      transferId, documentId, totalBytes, chunkSize,
      totalChunks: Math.ceil(totalBytes / chunkSize),
      digest: Buffer.from(sha256, "hex"), chunks: new Map(), receivedBytes: 0, timer: null
    };
    transfer.timer = setTimeout(() => this.drop(transferId), this.timeoutMs);
    transfer.timer.unref?.();
    this.transfers.set(transferId, transfer);
    this.reservedBytes += totalBytes;
  }

  addChunk({ transferId, documentId, chunkIndex, dataBase64 }) {
    const transfer = this.get(transferId, documentId);
    if (!Number.isSafeInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= transfer.totalChunks) {
      throw new TypeError("Chunk index is invalid.");
    }
    const expectedBytes = chunkIndex === transfer.totalChunks - 1
      ? transfer.totalBytes - chunkIndex * transfer.chunkSize : transfer.chunkSize;
    if (typeof dataBase64 !== "string" || !dataBase64 || !BASE64.test(dataBase64)) {
      throw new TypeError("Chunk must be canonical base64.");
    }
    const bytes = Buffer.from(dataBase64, "base64");
    if (bytes.byteLength !== expectedBytes || bytes.toString("base64") !== dataBase64) {
      throw new TypeError("Chunk length or encoding is invalid.");
    }
    const previous = transfer.chunks.get(chunkIndex);
    if (previous) {
      if (!previous.equals(bytes)) throw new TypeError("Conflicting duplicate chunk.");
      return;
    }
    transfer.chunks.set(chunkIndex, bytes);
    transfer.receivedBytes += bytes.byteLength;
  }

  complete({ transferId, documentId }) {
    const transfer = this.get(transferId, documentId);
    if (transfer.chunks.size !== transfer.totalChunks || transfer.receivedBytes !== transfer.totalBytes) {
      throw new Error("Transfer is incomplete.");
    }
    const payload = Buffer.concat(
      Array.from({ length: transfer.totalChunks }, (_, index) => transfer.chunks.get(index)),
      transfer.totalBytes
    );
    const digest = createHash("sha256").update(payload).digest();
    if (!timingSafeEqual(digest, transfer.digest)) {
      this.drop(transferId);
      throw new Error("Transfer checksum mismatch.");
    }
    this.drop(transferId);
    return new Uint8Array(payload);
  }

  abort({ transferId, documentId }) {
    this.get(transferId, documentId);
    this.drop(transferId);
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

  drop(transferId) {
    const transfer = this.transfers.get(transferId);
    if (!transfer) return;
    clearTimeout(transfer.timer);
    this.reservedBytes -= transfer.totalBytes;
    this.transfers.delete(transferId);
  }
}

module.exports = { DocumentTransferReceiver };
