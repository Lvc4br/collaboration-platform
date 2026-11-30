export interface DocumentUpdateRecord {
  updateId: string;
  update: Uint8Array;
  sequence: number;
}

export interface DocumentSnapshotRecord {
  snapshot: Uint8Array | null;
  sequence: number;
}

export interface DocumentRepository {
  ensureDocument(input: { sessionId: string; documentId: string }): Promise<void>;
  getDocumentSnapshot(input: { sessionId: string; documentId: string }): Promise<DocumentSnapshotRecord | null>;
  getDocumentState(input: { sessionId: string; documentId: string }): Promise<(DocumentSnapshotRecord & { updates: DocumentUpdateRecord[] }) | null>;
  appendUpdate(input: {
    sessionId: string;
    documentId: string;
    updateId: string;
    update: Uint8Array;
    expectedSequence?: number;
  }): Promise<{ stored: boolean; duplicate: boolean; sequence: number }>;
  getUpdates(input: { sessionId: string; documentId: string }): Promise<DocumentUpdateRecord[]>;
  compactDocument(input: {
    sessionId: string;
    documentId: string;
    snapshot: Uint8Array;
    throughSequence: number;
  }): Promise<{ compacted: boolean; removedUpdates: number; sequence: number }>;
  deleteDocument(input: { sessionId: string; documentId: string }): Promise<boolean>;
}

export class InMemoryDocumentRepository implements DocumentRepository {}
export class PostgresDocumentRepository implements DocumentRepository {
  constructor(pool: { connect(): Promise<unknown>; query(text: string, values?: unknown[]): Promise<unknown> });
  subscribe(
    listener: (event: { sessionId: string; documentId: string; sequence: number }) => void | Promise<void>,
    options?: {
      onReconnect?: () => void | Promise<void>;
      onDisconnect?: () => void;
      retryMinMs?: number;
      retryMaxMs?: number;
    }
  ): Promise<() => Promise<void>>;
}
