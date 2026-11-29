export interface DocumentUpdateRecord {
  updateId: string;
  update: Uint8Array;
}

export interface DocumentRepository {
  ensureDocument(input: { sessionId: string; documentId: string }): Promise<void>;
  appendUpdate(input: {
    sessionId: string;
    documentId: string;
    updateId: string;
    update: Uint8Array;
  }): Promise<{ stored: boolean; duplicate: boolean }>;
  getUpdates(input: { sessionId: string; documentId: string }): Promise<DocumentUpdateRecord[]>;
  deleteDocument(input: { sessionId: string; documentId: string }): Promise<boolean>;
}

export class InMemoryDocumentRepository implements DocumentRepository {}
export class PostgresDocumentRepository implements DocumentRepository {
  constructor(pool: { connect(): Promise<unknown>; query(text: string, values?: unknown[]): Promise<unknown> });
}
