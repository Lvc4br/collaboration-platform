import { createHash } from "node:crypto";
import { SessionOperationCoordinator } from "./session-operation-coordinator.js";
import { subscribePostgresNotifications } from "./postgres-notification-listener.js";

const MAX_UPDATE_BYTES = 64 * 1024;
const MAX_SNAPSHOT_BYTES = 16 * 1024 * 1024;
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

function validateTransferUpdate(update) {
  if (!(update instanceof Uint8Array) || update.byteLength < 1 || update.byteLength > MAX_SNAPSHOT_BYTES) {
    throw new RangeError("Transferred document update must contain between 1 byte and 16 MiB.");
  }
}

function validateSnapshot(snapshot, throughSequence) {
  if (!(snapshot instanceof Uint8Array) || snapshot.byteLength < 1 || snapshot.byteLength > MAX_SNAPSHOT_BYTES) {
    throw new RangeError("Document snapshot must contain between 1 byte and 16 MiB.");
  }
  if (!Number.isSafeInteger(throughSequence) || throughSequence < 0) {
    throw new TypeError("throughSequence must be a non-negative safe integer.");
  }
}

function asBytes(value) {
  return new Uint8Array(value);
}

function hashUpdate(update, algorithm = "sha256") {
  const input = algorithm === "md5" ? Buffer.from(update).toString("hex") : update;
  return createHash(algorithm).update(input).digest("hex");
}

function assertSameHash(existingHash, algorithm, incoming) {
  if (existingHash.trim() !== hashUpdate(incoming, algorithm)) {
    throw new Error("Update ID is already in use with a different payload.");
  }
}

/**
 * PostgreSQL snapshot + append-only Yjs update journal.
 * Compaction replaces the snapshot and removes only journal rows at or below
 * the caller's known sequence. Later updates remain available for replay.
 */
export class PostgresDocumentRepository {
  constructor(pool, { outboxEnabled = true } = {}) {
    if (!pool || typeof pool.connect !== "function") {
      throw new TypeError("A node-postgres compatible pool is required.");
    }
    if (typeof outboxEnabled !== "boolean") throw new TypeError("outboxEnabled must be a boolean.");
    this.pool = pool;
    this.outboxEnabled = outboxEnabled;
  }

  async #transaction(operation) {
    const client = await this.pool.connect();
    let released = false;
    const release = (error) => {
      if (released) return;
      released = true;
      client.release(error);
    };
    try {
      await client.query("BEGIN");
      const result = await operation(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        // Discard a connection whose transaction state could not be reset.
        release(rollbackError);
        throw new AggregateError([error, rollbackError], "PostgreSQL transaction failed and rollback could not restore the connection.", {
          cause: error
        });
      }
      throw error;
    } finally {
      release();
    }
  }

  async #nextAggregateSequence(client, aggregateId) {
    const result = await client.query(
      `INSERT INTO collaboration_event_aggregate_sequences (aggregate_id, last_sequence)
       VALUES ($1, GREATEST(1, COALESCE((
         SELECT MAX(aggregate_sequence) + 1
         FROM collaboration_event_outbox WHERE aggregate_id = $1
       ), 1)))
       ON CONFLICT (aggregate_id)
       DO UPDATE SET last_sequence = GREATEST(
         collaboration_event_aggregate_sequences.last_sequence,
         COALESCE((
           SELECT MAX(aggregate_sequence)
           FROM collaboration_event_outbox WHERE aggregate_id = $1
         ), 0)
       ) + 1,
       updated_at = NOW()
       RETURNING last_sequence`,
      [aggregateId]
    );
    return Number(result.rows[0].last_sequence);
  }

  async ensureDocument({ sessionId, documentId }) {
    validateDocumentKey(sessionId, documentId);
    await this.pool.query(
      `INSERT INTO collaboration_documents (session_id, document_id)
       VALUES ($1, $2) ON CONFLICT (session_id, document_id) DO NOTHING`,
      [sessionId, documentId]
    );
  }

  async getDocumentSnapshot({ sessionId, documentId }) {
    validateDocumentKey(sessionId, documentId);
    const result = await this.pool.query(
      `SELECT snapshot_data, snapshot_sequence
       FROM collaboration_documents WHERE session_id = $1 AND document_id = $2`,
      [sessionId, documentId]
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      snapshot: row.snapshot_data ? asBytes(row.snapshot_data) : null,
      sequence: Number(row.snapshot_sequence)
    };
  }

  async getDocumentState({ sessionId, documentId }) {
    validateDocumentKey(sessionId, documentId);
    return this.#transaction(async (client) => {
      await client.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const document = await client.query(
        `SELECT snapshot_data, snapshot_sequence
         FROM collaboration_documents WHERE session_id = $1 AND document_id = $2`,
        [sessionId, documentId]
      );
      const row = document.rows[0];
      if (!row) return null;
      const updates = await client.query(
        `SELECT update_id, update_data, sequence
         FROM collaboration_document_updates
         WHERE session_id = $1 AND document_id = $2
         ORDER BY sequence ASC`,
        [sessionId, documentId]
      );
      return {
        snapshot: row.snapshot_data ? asBytes(row.snapshot_data) : null,
        sequence: Number(row.snapshot_sequence),
        updates: updates.rows.map((item) => ({
          updateId: item.update_id,
          update: asBytes(item.update_data),
          sequence: Number(item.sequence)
        }))
      };
    });
  }


  async appendUpdate({ sessionId, documentId, updateId, update, expectedSequence, participantId }) {
    validateDocumentKey(sessionId, documentId);
    validateUpdate(updateId, update);
    if (participantId !== undefined && (typeof participantId !== "string" || !SAFE_ID.test(participantId))) {
      throw new TypeError("participantId must be a safe identifier.");
    }
    if (expectedSequence !== undefined && (!Number.isSafeInteger(expectedSequence) || expectedSequence < 0)) {
      throw new TypeError("expectedSequence must be a non-negative safe integer.");
    }
    return this.#transaction(async (client) => {
      if (participantId !== undefined) {
        // Serialize this authorization decision with role changes and session
        // closure. Whichever transaction locks the session row first wins:
        // a write already authorized may commit before demotion, while a
        // demotion committed first prevents the write from being appended.
        const authorization = await client.query(
          `SELECT s.status, p.role
           FROM collaboration_sessions s
           JOIN session_participants p ON p.session_id = s.id
           WHERE s.id = $1 AND p.id = $2
           FOR SHARE OF s, p`,
          [sessionId, participantId]
        );
        const access = authorization.rows[0];
        if (access?.status !== "active" || !["owner", "editor"].includes(access.role)) {
          throw new Error("Participant is not authorized to modify this document.");
        }
      }
      const document = await client.query(
        `SELECT snapshot_sequence,
          GREATEST(snapshot_sequence, COALESCE((
            SELECT MAX(sequence) FROM collaboration_document_updates
            WHERE session_id = $1 AND document_id = $2
          ), 0)) AS latest_sequence
         FROM collaboration_documents
         WHERE session_id = $1 AND document_id = $2 FOR UPDATE`,
        [sessionId, documentId]
      );
      if (!document.rows[0]) throw new Error("Document has not been initialized for this session.");

      const duplicate = await client.query(
        `SELECT payload_hash, hash_algorithm, sequence
         FROM collaboration_document_update_receipts
         WHERE session_id = $1 AND document_id = $2 AND update_id = $3`,
        [sessionId, documentId, updateId]
      );
      if (duplicate.rows[0]) {
        assertSameHash(duplicate.rows[0].payload_hash, duplicate.rows[0].hash_algorithm, update);
        return { stored: false, duplicate: true, sequence: Number(duplicate.rows[0].sequence) };
      }
      if (expectedSequence !== undefined &&
          Number(document.rows[0].latest_sequence) !== expectedSequence) {
        throw new Error("Document replica is stale; reopen and synchronize before writing.");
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

      const inserted = await client.query(
        `INSERT INTO collaboration_document_updates
          (session_id, document_id, update_id, update_data)
         VALUES ($1, $2, $3, $4) RETURNING sequence`,
        [sessionId, documentId, updateId, Buffer.from(update)]
      );
      const sequence = Number(inserted.rows[0].sequence);
      await client.query(
        `INSERT INTO collaboration_document_update_receipts
          (session_id, document_id, update_id, payload_hash, hash_algorithm, sequence)
         VALUES ($1, $2, $3, $4, 'sha256', $5)`,
        [sessionId, documentId, updateId, hashUpdate(update), sequence]
      );
      if (this.outboxEnabled) {
        const aggregateKey = JSON.stringify([sessionId, documentId]);
        const eventId = `document.updated:${createHash("sha256").update(JSON.stringify([sessionId, documentId, updateId])).digest("hex")}`;
        const aggregateId = `document:${createHash("sha256").update(aggregateKey).digest("hex")}`;
        const eventSequence = await this.#nextAggregateSequence(client, aggregateId);
        await client.query(
          `INSERT INTO collaboration_event_outbox
            (event_id, event_type, aggregate_id, aggregate_sequence, payload)
           VALUES ($1, 'document.updated', $2, $3, $4::jsonb)
           ON CONFLICT (event_id) DO NOTHING`,
          [
            eventId,
            aggregateId,
            eventSequence,
            JSON.stringify({ sessionId, documentId, updateId, sequence, aggregateSequence: eventSequence })
          ]
        );
      }
      await client.query(
        "SELECT pg_notify('collaboration_document_events', $1)",
        [JSON.stringify({ sessionId, documentId, sequence })]
      );
      return { stored: true, duplicate: false, sequence };
    });
  }

  async subscribe(listener, options = {}) {
    if (typeof listener !== "function") throw new TypeError("A document event listener is required.");
    return subscribePostgresNotifications(this.pool, {
      ...options,
      channels: ["collaboration_document_events"],
      listener: (_channel, event) => {
        if (typeof event?.sessionId !== "string" || typeof event?.documentId !== "string" ||
            !Number.isSafeInteger(event?.sequence) || event.sequence < 0) return;
        return listener(event);
      }
    });
  }

  async getUpdates({ sessionId, documentId }) {
    validateDocumentKey(sessionId, documentId);
    const result = await this.pool.query(
      `SELECT update_id, update_data, sequence
       FROM collaboration_document_updates
       WHERE session_id = $1 AND document_id = $2
       ORDER BY sequence ASC`,
      [sessionId, documentId]
    );
    return result.rows.map((row) => ({
      updateId: row.update_id,
      update: asBytes(row.update_data),
      sequence: Number(row.sequence)
    }));
  }

  async compactDocument({ sessionId, documentId, snapshot, throughSequence }) {
    validateDocumentKey(sessionId, documentId);
    validateSnapshot(snapshot, throughSequence);
    return this.#transaction(async (client) => {
      const locked = await client.query(
        `SELECT snapshot_sequence,
          GREATEST(snapshot_sequence, COALESCE((
            SELECT MAX(sequence) FROM collaboration_document_updates
            WHERE session_id = $1 AND document_id = $2
          ), 0)) AS latest_sequence
         FROM collaboration_documents
         WHERE session_id = $1 AND document_id = $2 FOR UPDATE`,
        [sessionId, documentId]
      );
      if (!locked.rows[0]) throw new Error("Document has not been initialized for this session.");
      const currentSequence = Number(locked.rows[0].snapshot_sequence);
      if (throughSequence < currentSequence) {
        throw new RangeError("Snapshot sequence cannot move backwards.");
      }
      if (throughSequence > Number(locked.rows[0].latest_sequence)) {
        throw new RangeError("Snapshot sequence is ahead of the committed journal.");
      }
      const boundary = await client.query(
        `SELECT MAX(sequence) AS sequence FROM collaboration_document_updates
         WHERE session_id = $1 AND document_id = $2 AND sequence <= $3`,
        [sessionId, documentId, throughSequence]
      );
      const latestRepresentedSequence = boundary.rows[0]?.sequence == null
        ? currentSequence
        : Number(boundary.rows[0].sequence);
      if (throughSequence !== latestRepresentedSequence) {
        throw new RangeError("Snapshot sequence must match a committed update boundary.");
      }

      await client.query(
        `UPDATE collaboration_documents
         SET snapshot_data = $3, snapshot_sequence = $4
         WHERE session_id = $1 AND document_id = $2`,
        [sessionId, documentId, Buffer.from(snapshot), throughSequence]
      );
      const deleted = await client.query(
        `DELETE FROM collaboration_document_updates
         WHERE session_id = $1 AND document_id = $2 AND sequence <= $3`,
        [sessionId, documentId, throughSequence]
      );
      if (this.outboxEnabled) {
        const aggregateId = `document:${createHash("sha256").update(JSON.stringify([sessionId, documentId])).digest("hex")}`;
        const eventId = `document.compacted:${createHash("sha256").update(JSON.stringify([sessionId, documentId, throughSequence])).digest("hex")}`;
        const eventSequence = await this.#nextAggregateSequence(client, aggregateId);
        await client.query(
          `INSERT INTO collaboration_event_outbox
            (event_id, event_type, aggregate_id, aggregate_sequence, payload)
           VALUES ($1, 'document.compacted', $2, $3, $4::jsonb)
           ON CONFLICT (event_id) DO NOTHING`,
          [eventId, aggregateId, eventSequence,
            JSON.stringify({ sessionId, documentId, sequence: throughSequence, aggregateSequence: eventSequence })]
        );
      }
      await client.query(
        "SELECT pg_notify('collaboration_document_events', $1)",
        [JSON.stringify({ sessionId, documentId, sequence: throughSequence })]
      );
      return { compacted: true, removedUpdates: deleted.rowCount ?? 0, sequence: throughSequence };
    });
  }

  async storeSnapshot({ sessionId, documentId, transferId, update, snapshot, expectedSequence, participantId }) {
    validateDocumentKey(sessionId, documentId);
    validateUpdate(transferId, new Uint8Array([1]));
    validateTransferUpdate(update);
    validateSnapshot(snapshot, expectedSequence);
    if (participantId !== undefined && (typeof participantId !== "string" || !SAFE_ID.test(participantId))) {
      throw new TypeError("participantId must be a safe identifier.");
    }
    return this.#transaction(async (client) => {
      if (participantId !== undefined) {
        const authorization = await client.query(
          `SELECT s.status, p.role
           FROM collaboration_sessions s
           JOIN session_participants p ON p.session_id = s.id
           WHERE s.id = $1 AND p.id = $2
           FOR SHARE OF s, p`,
          [sessionId, participantId]
        );
        const access = authorization.rows[0];
        if (access?.status !== "active" || !["owner", "editor"].includes(access.role)) {
          throw new Error("Participant is not authorized to modify this document.");
        }
      }
      const locked = await client.query(
        `SELECT GREATEST(snapshot_sequence, COALESCE((SELECT MAX(sequence)
          FROM collaboration_document_updates WHERE session_id = $1 AND document_id = $2), 0)) AS latest_sequence
         FROM collaboration_documents WHERE session_id = $1 AND document_id = $2 FOR UPDATE`,
        [sessionId, documentId]
      );
      if (!locked.rows[0]) throw new Error("Document has not been initialized for this session.");
      const duplicate = await client.query(
        `SELECT payload_hash, hash_algorithm, sequence FROM collaboration_document_update_receipts
         WHERE session_id = $1 AND document_id = $2 AND update_id = $3`,
        [sessionId, documentId, transferId]
      );
      if (duplicate.rows[0]) {
        assertSameHash(duplicate.rows[0].payload_hash, duplicate.rows[0].hash_algorithm, update);
        return { stored: false, duplicate: true, sequence: Number(duplicate.rows[0].sequence) };
      }
      const latest = Number(locked.rows[0].latest_sequence);
      if (latest !== expectedSequence) throw new Error("Document replica is stale; reopen and synchronize before writing.");
      // Share the journal's BIGSERIAL allocator with snapshot revisions.
      // Advancing snapshot_sequence arithmetically would leave the sequence
      // generator behind, allowing a later incremental update to receive a
      // lower sequence than the snapshot it follows.
      const allocated = await client.query(
        "SELECT nextval(pg_get_serial_sequence('collaboration_document_updates', 'sequence')) AS sequence"
      );
      const committedSequence = Number(allocated.rows[0]?.sequence);
      if (!Number.isSafeInteger(committedSequence) || committedSequence <= expectedSequence) {
        throw new RangeError("Document sequence allocator returned an invalid revision.");
      }
      await client.query(
        `UPDATE collaboration_documents SET snapshot_data = $3, snapshot_sequence = $4
         WHERE session_id = $1 AND document_id = $2`,
        [sessionId, documentId, Buffer.from(snapshot), committedSequence]
      );
      await client.query(
        `DELETE FROM collaboration_document_updates WHERE session_id = $1 AND document_id = $2`,
        [sessionId, documentId]
      );
      await client.query(
        `INSERT INTO collaboration_document_update_receipts
          (session_id, document_id, update_id, payload_hash, hash_algorithm, sequence)
         VALUES ($1, $2, $3, $4, 'sha256', $5)`,
        [sessionId, documentId, transferId, hashUpdate(update), committedSequence]
      );
      if (this.outboxEnabled) {
        const aggregateId = `document:${createHash("sha256").update(JSON.stringify([sessionId, documentId])).digest("hex")}`;
        const eventId = `document.snapshot.stored:${createHash("sha256").update(JSON.stringify([sessionId, documentId, transferId])).digest("hex")}`;
        const eventSequence = await this.#nextAggregateSequence(client, aggregateId);
        await client.query(
          `INSERT INTO collaboration_event_outbox
            (event_id, event_type, aggregate_id, aggregate_sequence, payload)
           VALUES ($1, 'document.snapshot.stored', $2, $3, $4::jsonb)
           ON CONFLICT (event_id) DO NOTHING`,
          [eventId, aggregateId, eventSequence,
            JSON.stringify({ sessionId, documentId, sequence: committedSequence, aggregateSequence: eventSequence })]
        );
      }
      await client.query(
        "SELECT pg_notify('collaboration_document_events', $1)",
        [JSON.stringify({ sessionId, documentId, sequence: committedSequence })]
      );
      return { stored: true, duplicate: false, sequence: committedSequence };
    });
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
  #authorizeWrite;
  #operationCoordinator;

  constructor({ authorizeWrite, operationCoordinator } = {}) {
    if (authorizeWrite !== undefined && typeof authorizeWrite !== "function") {
      throw new TypeError("authorizeWrite must be a function.");
    }
    if (authorizeWrite && operationCoordinator === undefined) {
      throw new TypeError("operationCoordinator is required when write authorization is enabled.");
    }
    const coordinator = operationCoordinator ?? new SessionOperationCoordinator();
    if (!coordinator || typeof coordinator.run !== "function") {
      throw new TypeError("operationCoordinator must provide run(sessionId, operation).");
    }
    this.#authorizeWrite = authorizeWrite;
    this.#operationCoordinator = coordinator;
  }

  #key(sessionId, documentId) {
    validateDocumentKey(sessionId, documentId);
    return JSON.stringify([sessionId, documentId]);
  }

  async ensureDocument(input) {
    return this.#operationCoordinator.run(input.sessionId, async () => {
      const key = this.#key(input.sessionId, input.documentId);
      if (!this.#documents.has(key)) {
        this.#documents.set(key, {
          snapshot: null, snapshotSequence: 0, sequence: 0,
          journal: new Map(), receipts: new Map()
        });
      }
    });
  }

  async getDocumentSnapshot({ sessionId, documentId }) {
    return this.#operationCoordinator.run(sessionId, async () => {
      const document = this.#documents.get(this.#key(sessionId, documentId));
      if (!document) return null;
      return {
        snapshot: document.snapshot ? new Uint8Array(document.snapshot) : null,
        sequence: document.snapshotSequence
      };
    });
  }

  async getDocumentState({ sessionId, documentId }) {
    return this.#operationCoordinator.run(sessionId, async () => {
      const document = this.#documents.get(this.#key(sessionId, documentId));
      if (!document) return null;
      return {
        snapshot: document.snapshot ? new Uint8Array(document.snapshot) : null,
        sequence: document.snapshotSequence,
        updates: [...document.journal].map(([updateId, item]) => ({
          updateId, update: new Uint8Array(item.update), sequence: item.sequence
        }))
      };
    });
  }

  async appendUpdate({ sessionId, documentId, updateId, update, expectedSequence, participantId }) {
    return this.#operationCoordinator.run(sessionId, async () => {
      const key = this.#key(sessionId, documentId);
      validateUpdate(updateId, update);
      if (this.#authorizeWrite && participantId === undefined) {
        throw new TypeError("participantId is required when document write authorization is enabled.");
      }
      if (participantId !== undefined) {
        if (typeof participantId !== "string" || !SAFE_ID.test(participantId)) {
          throw new TypeError("participantId must be a safe identifier.");
        }
        if (this.#authorizeWrite && !(await this.#authorizeWrite({ sessionId, participantId }))) {
          throw new Error("Participant is not authorized to modify this document.");
        }
      }
      const document = this.#documents.get(key);
      if (!document) throw new Error("Document has not been initialized for this session.");
      if (document.receipts.has(updateId)) {
        const receipt = document.receipts.get(updateId);
        assertSameHash(receipt.payloadHash, "sha256", update);
        return { stored: false, duplicate: true, sequence: receipt.sequence };
      }
      if (expectedSequence !== undefined && expectedSequence !== document.sequence) {
        throw new Error("Document replica is stale; reopen and synchronize before writing.");
      }
      const totalBytes = [...document.journal.values()].reduce((sum, item) => sum + item.update.byteLength, 0);
      if (document.journal.size >= MAX_UPDATES_PER_DOCUMENT || totalBytes + update.byteLength > MAX_LOG_BYTES_PER_DOCUMENT) {
        throw new RangeError("Document update journal limit reached; compaction is required.");
      }
      const sequence = ++document.sequence;
      document.journal.set(updateId, { update: new Uint8Array(update), sequence });
      document.receipts.set(updateId, { payloadHash: hashUpdate(update), sequence });
      return { stored: true, duplicate: false, sequence };
    });
  }

  async getUpdates({ sessionId, documentId }) {
    return this.#operationCoordinator.run(sessionId, async () => {
      const document = this.#documents.get(this.#key(sessionId, documentId));
      if (!document) return [];
      return [...document.journal].map(([updateId, item]) => ({
        updateId, update: new Uint8Array(item.update), sequence: item.sequence
      }));
    });
  }

  async compactDocument({ sessionId, documentId, snapshot, throughSequence }) {
    return this.#operationCoordinator.run(sessionId, async () => {
      validateSnapshot(snapshot, throughSequence);
      const document = this.#documents.get(this.#key(sessionId, documentId));
      if (!document) throw new Error("Document has not been initialized for this session.");
      if (throughSequence < document.snapshotSequence || throughSequence > document.sequence) {
        throw new RangeError("Snapshot sequence is outside the document journal range.");
      }
      const represented = [...document.journal.values()]
        .filter((item) => item.sequence <= throughSequence)
        .reduce((latest, item) => Math.max(latest, item.sequence), document.snapshotSequence);
      if (throughSequence !== represented) {
        throw new RangeError("Snapshot sequence must match a committed update boundary.");
      }
      document.snapshot = new Uint8Array(snapshot);
      document.snapshotSequence = throughSequence;
      let removedUpdates = 0;
      for (const [updateId, item] of document.journal) {
        if (item.sequence <= throughSequence) {
          document.journal.delete(updateId);
          removedUpdates += 1;
        }
      }
      return { compacted: true, removedUpdates, sequence: throughSequence };
    });
  }

  async storeSnapshot({ sessionId, documentId, transferId, update, snapshot, expectedSequence, participantId }) {
    return this.#operationCoordinator.run(sessionId, async () => {
      const key = this.#key(sessionId, documentId);
      validateUpdate(transferId, new Uint8Array([1]));
      validateTransferUpdate(update);
      validateSnapshot(snapshot, expectedSequence);
      if (this.#authorizeWrite && participantId === undefined) {
        throw new TypeError("participantId is required when document write authorization is enabled.");
      }
      if (participantId !== undefined) {
        if (typeof participantId !== "string" || !SAFE_ID.test(participantId)) {
          throw new TypeError("participantId must be a safe identifier.");
        }
        if (this.#authorizeWrite && !(await this.#authorizeWrite({ sessionId, participantId }))) {
          throw new Error("Participant is not authorized to modify this document.");
        }
      }
      const document = this.#documents.get(key);
      if (!document) throw new Error("Document has not been initialized for this session.");
      if (document.receipts.has(transferId)) {
        const receipt = document.receipts.get(transferId);
        assertSameHash(receipt.payloadHash, "sha256", update);
        return { stored: false, duplicate: true, sequence: receipt.sequence };
      }
      if (document.sequence !== expectedSequence) throw new Error("Document replica is stale; reopen and synchronize before writing.");
      const committedSequence = expectedSequence + 1;
      if (!Number.isSafeInteger(committedSequence)) throw new RangeError("Document sequence limit reached.");
      document.snapshot = new Uint8Array(snapshot);
      document.snapshotSequence = committedSequence;
      document.sequence = committedSequence;
      document.journal.clear();
      document.receipts.set(transferId, { payloadHash: hashUpdate(update), sequence: committedSequence });
      return { stored: true, duplicate: false, sequence: committedSequence };
    });
  }
  async deleteDocument({ sessionId, documentId }) {
    return this.#operationCoordinator.run(sessionId, async () => {
      return this.#documents.delete(this.#key(sessionId, documentId));
    });
  }
}
