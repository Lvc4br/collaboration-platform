const MAX_UPDATE_BYTES = 64 * 1024;
const MAX_UPDATES_PER_DOCUMENT = 10_000;
const MAX_LOG_BYTES_PER_DOCUMENT = 16 * 1024 * 1024;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function validateDocumentKey(sessionId, documentId) {
  if (typeof sessionId !== "string" || !sessionId.trim() || sessionId.length > 128) {
    throw new TypeError("A valid sessionId is required.");
  }
  if (typeof documentId !== "string" || !SAFE_ID.test(documentId)) {
    throw new TypeError("documentId must be a safe identifier of at most 128 characters.");
  }
}

function validateUpdate(updateId, update) {
  if (typeof updateId !== "string" || !SAFE_ID.test(updateId)) {
    throw new TypeError("updateId must be a safe identifier of at most 128 characters.");
  }
  if (!(update instanceof Uint8Array) || update.byteLength < 1 || update.byteLength > MAX_UPDATE_BYTES) {
    throw new RangeError("Document update must contain between 1 byte and 64 KiB.");
  }
}

function asBytes(value) {
  return value instanceof Uint8Array ? new Uint8Array(value) : new Uint8Array(value);
}

function sameBytes(left, right) {
  const a = asBytes(left);
  const b = asBytes(right);
  return a.byteLength === b.byteLength && a.every((byte, index) => byte === b[index]);
}

function assertSameUpdate(existing, incoming) {
  if (!sameBytes(existing, incoming)) {
    throw new Error("Update ID is already in use with a different payload.");
  }
}

/**
 * Append-only PostgreSQL journal for Yjs updates.
 * A node-postgres compatible Pool is injected by the application.
 */
export class PostgresDocumentRepository {
  constructor(pool) {
    if (!pool || typeof pool.connect !== "function") {
      throw new TypeError("A node-postgres compatible pool is required.");
    }
    this.pool = pool;
  }

  async #transaction(operation) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await operation(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try { await client.query("ROLLBACK"); } catch { /* preserve original error */ }
      throw error;
    } finally {
      client.release();
    }
  }

  async ensureDocument({ sessionId, documentId }) {
    validateDocumentKey(sessionId, documentId);
    await this.pool.query(
      `INSERT INTO collaboration_documents (session_id, document_id)
       VALUES ($1, $2) ON CONFLICT (session_id, document_id) DO NOTHING`,
      [sessionId, documentId]
    );
  }

  async appendUpdate({ sessionId, documentId, updateId, update }) {
    validateDocumentKey(sessionId, documentId);
    validateUpdate(updateId, update);
    return this.#transaction(async (client) => {
      const document = await client.query(
        `SELECT document_id FROM collaboration_documents
         WHERE session_id = $1 AND document_id = $2 FOR UPDATE`,
        [sessionId, documentId]
      );
      if (!document.rows[0]) throw new Error("Document has not been initialized for this session.");

      const duplicate = await client.query(
        `SELECT update_data FROM collaboration_document_updates
         WHERE session_id = $1 AND document_id = $2 AND update_id = $3`,
        [sessionId, documentId, updateId]
      );
      if (duplicate.rows[0]) {
        assertSameUpdate(duplicate.rows[0].update_data, update);
        return { stored: false, duplicate: true };
      }

      const usage = await client.query(
        `SELECT COUNT(*)::int AS update_count,
                COALESCE(SUM(octet_length(update_data)), 0)::bigint AS total_bytes
         FROM collaboration_document_updates
         WHERE session_id = $1 AND document_id = $2`,
        [sessionId, documentId]
      );
      const count = Number(usage.rows[0]?.update_count ?? 0);
      const bytes = Number(usage.rows[0]?.total_bytes ?? 0);
      if (count >= MAX_UPDATES_PER_DOCUMENT || bytes + update.byteLength > MAX_LOG_BYTES_PER_DOCUMENT) {
        throw new RangeError("Document update journal limit reached; compaction is required.");
      }

      await client.query(
        `INSERT INTO collaboration_document_updates
          (session_id, document_id, update_id, update_data)
         VALUES ($1, $2, $3, $4)`,
        [sessionId, documentId, updateId, Buffer.from(update)]
      );
      return { stored: true, duplicate: false };
    });
  }

  async getUpdates({ sessionId, documentId }) {
    validateDocumentKey(sessionId, documentId);
    const result = await this.pool.query(
      `SELECT update_id, update_data
       FROM collaboration_document_updates
       WHERE session_id = $1 AND document_id = $2
       ORDER BY created_at ASC, update_id ASC`,
      [sessionId, documentId]
    );
    return result.rows.map((row) => ({
      updateId: row.update_id,
      update: asBytes(row.update_data)
    }));
  }

  async deleteDocument({ sessionId, documentId }) {
    validateDocumentKey(sessionId, documentId);
    const result = await this.pool.query(
      `DELETE FROM collaboration_documents
       WHERE session_id = $1 AND document_id = $2`,
      [sessionId, documentId]
    );
    return result.rowCount > 0;
  }
}

export class InMemoryDocumentRepository {
  #documents = new Map();

  #key(sessionId, documentId) {
    validateDocumentKey(sessionId, documentId);
    return JSON.stringify([sessionId, documentId]);
  }

  async ensureDocument(input) {
    const key = this.#key(input.sessionId, input.documentId);
    if (!this.#documents.has(key)) this.#documents.set(key, new Map());
  }

  async appendUpdate({ sessionId, documentId, updateId, update }) {
    const key = this.#key(sessionId, documentId);
    validateUpdate(updateId, update);
    const journal = this.#documents.get(key);
    if (!journal) throw new Error("Document has not been initialized for this session.");
    if (journal.has(updateId)) {
      assertSameUpdate(journal.get(updateId), update);
      return { stored: false, duplicate: true };
    }
    const totalBytes = [...journal.values()].reduce((sum, item) => sum + item.byteLength, 0);
    if (journal.size >= MAX_UPDATES_PER_DOCUMENT || totalBytes + update.byteLength > MAX_LOG_BYTES_PER_DOCUMENT) {
      throw new RangeError("Document update journal limit reached; compaction is required.");
    }
    journal.set(updateId, new Uint8Array(update));
    return { stored: true, duplicate: false };
  }

  async getUpdates({ sessionId, documentId }) {
    const journal = this.#documents.get(this.#key(sessionId, documentId));
    if (!journal) return [];
    return [...journal].map(([updateId, update]) => ({ updateId, update: new Uint8Array(update) }));
  }

  async deleteDocument({ sessionId, documentId }) {
    return this.#documents.delete(this.#key(sessionId, documentId));
  }
}
