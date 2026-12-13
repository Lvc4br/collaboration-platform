export const MAX_TRANSFER_BYTES: 16777216;
export const MAX_CHUNK_BYTES: 49152;
export const DEFAULT_TRANSFER_TIMEOUT_MS: 30000;
export const DEFAULT_MAX_ACTIVE_TRANSFERS: 2;

export interface DocumentTransferStart {
  transferId: string;
  documentId: string;
  totalBytes: number;
  chunkSize: number;
  sha256: string;
  syncStateVectorBase64?: string;
}

export interface DocumentTransferChunk {
  transferId: string;
  documentId: string;
  chunkIndex: number;
  dataBase64: string;
}

export interface DocumentTransferReference {
  transferId: string;
  documentId: string;
}

export class DocumentTransferAssembler {
  constructor(options?: {
    maxTransferBytes?: number;
    maxChunkBytes?: number;
    maxActiveTransfers?: number;
    timeoutMs?: number;
  });
  readonly limits: Readonly<{
    maxTransferBytes: number;
    maxChunkBytes: number;
    maxActiveTransfers: number;
    timeoutMs: number;
  }>;
  readonly activeCount: number;
  readonly reservedBytes: number;
  start(input: DocumentTransferStart): Readonly<{
    transferId: string;
    documentId: string;
    totalChunks: number;
    chunkSize: number;
    totalBytes: number;
    resumed: boolean;
    receivedChunks: number;
    completed: boolean;
  }>;
  addChunk(input: DocumentTransferChunk): Readonly<{
    accepted: true;
    duplicate: boolean;
    receivedChunks: number;
  }>;
  /** Returns verified bytes without releasing the reservation. */
  complete(input: DocumentTransferReference): Uint8Array;
  /** Re-arms bounded expiry after a failed durable persistence attempt. */
  retry(input: DocumentTransferReference): number;
  /** Releases the completed transfer after its durable side effect succeeds. */
  commit(input: DocumentTransferReference): number;
  abort(input: DocumentTransferReference): number;
  abortDocument(documentId: string): void;
  close(): void;
}
