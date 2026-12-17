const fs = require("node:fs/promises");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");

const SCHEMA_VERSION = 1;
const MAX_PENDING_BYTES = 16 * 1024 * 1024;
const MAX_EXPORT_BYTES = 64 * 1024 * 1024;
const MAX_EXPORT_ARCHIVE_BYTES = 90 * 1024 * 1024;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function validateIdentity(sessionId, documentId) {
  if (typeof sessionId !== "string" || !sessionId.trim() ||
      typeof documentId !== "string" || !documentId.trim()) {
    throw new TypeError("A session ID and document ID are required.");
  }
}

function encodeIdentity(sessionId, documentId) {
  return createHash("sha256").update(JSON.stringify([sessionId, documentId])).digest("hex");
}

async function syncDirectory(fsImpl, directoryPath) {
  let handle;
  try {
    handle = await fsImpl.open(directoryPath, "r");
    await handle.sync();
  } catch (error) {
    // Windows and some virtual/network filesystems do not expose directory
    // handles for fsync. File contents are still synced before replacement.
    if (!["EPERM", "EISDIR", "EINVAL", "ENOTSUP", "EACCES"].includes(error.code)) throw error;
  } finally {
    await handle?.close().catch(() => {});
  }
}

function decodeOperations(value, sessionId, documentId) {
  if (!value || value.schemaVersion !== SCHEMA_VERSION ||
      value.sessionId !== sessionId || value.documentId !== documentId ||
      !Array.isArray(value.operations)) {
    throw new Error("Local document recovery journal has an unsupported or mismatched format.");
  }
  let totalBytes = 0;
  const operationIds = new Set();
  const operations = value.operations.map((item) => {
    if (!item || typeof item.operationId !== "string" || !UUID_PATTERN.test(item.operationId) ||
        typeof item.updateBase64 !== "string" || !item.updateBase64 ||
        !BASE64_PATTERN.test(item.updateBase64)) {
      throw new Error("Local document recovery journal contains an invalid operation.");
    }
    if (operationIds.has(item.operationId)) {
      throw new Error("Local document recovery journal contains duplicate operation IDs.");
    }
    operationIds.add(item.operationId);
    const bytes = Buffer.from(item.updateBase64, "base64");
    if (bytes.byteLength === 0 || bytes.toString("base64") !== item.updateBase64) {
      throw new Error("Local document recovery journal contains invalid update bytes.");
    }
    totalBytes += bytes.byteLength;
    if (totalBytes > MAX_PENDING_BYTES) {
      throw new RangeError("Local document recovery journal exceeds the 16 MiB limit.");
    }
    return { operationId: item.operationId, bytes: new Uint8Array(bytes) };
  });
  return operations;
}

class DocumentRecoveryStore {
  constructor({ storagePath, fsImpl = fs, pathImpl = path }) {
    if (typeof storagePath !== "string" || !storagePath.trim()) {
      throw new TypeError("A VS Code global storage path is required.");
    }
    this.storagePath = storagePath;
    this.fs = fsImpl;
    this.path = pathImpl;
  }

  filePath(sessionId, documentId) {
    validateIdentity(sessionId, documentId);
    return this.path.join(this.storagePath, "document-recovery", encodeIdentity(sessionId, documentId) + ".json");
  }

  async cleanupStaleTemporaryFiles({ olderThanMs = 24 * 60 * 60 * 1000, now = Date.now() } = {}) {
    if (!Number.isFinite(olderThanMs) || olderThanMs < 0 || !Number.isFinite(now)) {
      throw new TypeError("Temporary-file cleanup age and clock must be valid numbers.");
    }
    const directory = this.path.join(this.storagePath, "document-recovery");
    let entries;
    try {
      entries = await this.fs.readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") return 0;
      throw error;
    }
    let removed = 0;
    for (const entry of entries) {
      if (!entry.isFile() || !/^[0-9a-f]{64}\.json\.[0-9a-f-]{36}\.tmp$/i.test(entry.name)) continue;
      const temporaryPath = this.path.join(directory, entry.name);
      let stat;
      try {
        stat = await this.fs.stat(temporaryPath);
      } catch (error) {
        if (error.code === "ENOENT") continue;
        throw error;
      }
      if (now - stat.mtimeMs < olderThanMs) continue;
      await this.fs.rm(temporaryPath, { force: true });
      removed += 1;
    }
    if (removed > 0) await syncDirectory(this.fs, directory);
    return removed;
  }

  async recoverStaleTemporaryJournal(sessionId, documentId, { olderThanMs = 24 * 60 * 60 * 1000, now = Date.now() } = {}) {
    const filePath = this.filePath(sessionId, documentId);
    const directory = this.path.dirname(filePath);
    const prefix = this.path.basename(filePath) + ".";
    let entries;
    try {
      entries = await this.fs.readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") return false;
      throw error;
    }

    const candidates = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.startsWith(prefix) ||
          !/^[0-9a-f-]{36}\.tmp$/i.test(entry.name.slice(prefix.length))) continue;
      const temporaryPath = this.path.join(directory, entry.name);
      let stat;
      try {
        stat = await this.fs.stat(temporaryPath);
      } catch (error) {
        if (error.code === "ENOENT") continue;
        throw error;
      }
      if (now - stat.mtimeMs < olderThanMs) continue;
      candidates.push({ temporaryPath, mtimeMs: stat.mtimeMs });
    }
    if (candidates.length === 0) return false;

    // A committed journal always wins. Stale temporary files are never allowed
    // to replace it, even if their contents happen to be valid.
    try {
      await this.fs.access(filePath);
      return false;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }

    const valid = [];
    for (const candidate of candidates) {
      let parsed;
      try {
        parsed = JSON.parse(await this.fs.readFile(candidate.temporaryPath, "utf8"));
        decodeOperations(parsed, sessionId, documentId);
      } catch {
        throw new Error("An abandoned local recovery temporary file is corrupted or mismatched; it was preserved for manual recovery.");
      }
      valid.push(candidate);
    }
    if (valid.length !== 1) {
      throw new Error("Multiple abandoned recovery temporary files exist for this document; none was promoted to avoid choosing an uncertain edit history.");
    }

    try {
      // Hard-link creation is exclusive: it cannot overwrite a journal that
      // another VS Code window committed while this recovery was inspecting it.
      await this.fs.link(valid[0].temporaryPath, filePath);
    } catch (error) {
      if (error.code === "EEXIST") return false;
      throw error;
    }
    await this.fs.rm(valid[0].temporaryPath, { force: true });
    await syncDirectory(this.fs, directory);
    return true;
  }

  journalV2Path(sessionId, documentId) {
    validateIdentity(sessionId, documentId);
    return this.path.join(this.storagePath, "document-recovery", encodeIdentity(sessionId, documentId) + ".v2");
  }

  async writeImmutableRecord(directory, filename, record) {
    await this.fs.mkdir(directory, { recursive: true });
    const destination = this.path.join(directory, filename);
    const temporary = destination + "." + randomUUID() + ".tmp";
    let handle;
    const data = JSON.stringify(record);
    try {
      handle = await this.fs.open(temporary, "wx", 0o600);
      await handle.writeFile(data, "utf8");
      await handle.sync();
      await handle.close();
      handle = null;
      try {
        await this.fs.link(temporary, destination);
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        const existing = await this.fs.readFile(destination, "utf8");
        if (existing !== data) {
          throw new Error("Conflicting immutable recovery record; pending edits were preserved and recovery failed closed.");
        }
      }
      await this.fs.rm(temporary, { force: true });
      await syncDirectory(this.fs, directory);
    } catch (error) {
      await handle?.close().catch(() => {});
      await this.fs.rm(temporary, { force: true }).catch(() => {});
      throw error;
    }
  }

  async ensureJournalIdentity(sessionId, documentId) {
    await this.writeImmutableRecord(this.journalV2Path(sessionId, documentId), "identity.json", {
      schemaVersion: 2, kind: "identity", sessionId, documentId
    });
  }

  async listV2Identities(directory) {
    const entries = await this.fs.readdir(directory, { withFileTypes: true });
    const identities = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^[0-9a-f]{64}\.v2$/i.test(entry.name)) continue;
      const identityPath = this.path.join(directory, entry.name, "identity.json");
      let identity;
      try {
        identity = JSON.parse(await this.fs.readFile(identityPath, "utf8"));
      } catch (error) {
        if (error.code === "ENOENT") throw new Error("A v2 recovery directory is missing its identity record; recovery failed closed.");
        throw new Error("A v2 recovery identity record is corrupted; recovery failed closed.");
      }
      if (!identity || identity.schemaVersion !== 2 || identity.kind !== "identity" ||
          typeof identity.sessionId !== "string" || typeof identity.documentId !== "string" ||
          entry.name !== encodeIdentity(identity.sessionId, identity.documentId) + ".v2") {
        throw new Error("A v2 recovery identity record is mismatched; recovery failed closed.");
      }
      identities.push(identity);
    }
    return identities;
  }

  async withJournalLock(sessionId, documentId, callback, { timeoutMs = 5000, retryMs = 25 } = {}) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 ||
        !Number.isSafeInteger(retryMs) || retryMs < 1) {
      throw new RangeError("Journal lock timeout must be a non-negative safe integer and retry interval must be a positive safe integer.");
    }
    const base = this.journalV2Path(sessionId, documentId);
    await this.fs.mkdir(base, { recursive: true });
    const lockPath = this.path.join(base, ".writer-lock");
    const startedAt = Date.now();
    while (true) {
      try {
        await this.fs.mkdir(lockPath);
      } catch (error) {
        // Only EEXIST from acquiring the lock means contention. An EEXIST
        // raised by the callback or owner-file write must propagate unchanged.
        if (error.code !== "EEXIST") throw error;
        if (Date.now() - startedAt >= timeoutMs) {
          throw new Error("The local recovery journal is locked by another writer. Pending edits were preserved; retry after the other window finishes or an operator verifies and removes an abandoned .writer-lock directory.");
        }
        await new Promise((resolve) => setTimeout(resolve, retryMs));
        continue;
      }

      const ownerToken = randomUUID();
      try {
        await this.fs.writeFile(this.path.join(lockPath, "owner.json"), JSON.stringify({
          token: ownerToken,
          pid: process.pid,
          acquiredAt: new Date().toISOString()
        }), { encoding: "utf8", flag: "wx", mode: 0o600 });
        await syncDirectory(this.fs, base);
        return await callback();
      } finally {
        // Never remove a lock directory that another process may have
        // recreated after an operator intervention or filesystem race.
        let ownsLock = false;
        try {
          const owner = JSON.parse(await this.fs.readFile(this.path.join(lockPath, "owner.json"), "utf8"));
          ownsLock = owner?.token === ownerToken;
        } catch {
          // If ownership cannot be proven, preserve the lock for manual review.
        }
        if (ownsLock) {
          await this.fs.rm(lockPath, { recursive: true, force: true });
          await syncDirectory(this.fs, base);
        }
      }
    }
  }

  async appendOperation(sessionId, documentId, operation) {
    validateIdentity(sessionId, documentId);
    if (!operation || typeof operation.operationId !== "string" || !UUID_PATTERN.test(operation.operationId) ||
        !(operation.bytes instanceof Uint8Array) || operation.bytes.byteLength === 0 ||
        operation.bytes.byteLength > MAX_PENDING_BYTES) {
      throw new TypeError("A pending document operation is invalid.");
    }
    const base = this.journalV2Path(sessionId, documentId);
    await this.withJournalLock(sessionId, documentId, async () => {
      await this.cleanupJournalV2TemporaryFiles(sessionId, documentId);
      await this.ensureJournalIdentity(sessionId, documentId);
      // Include any still-present v1 snapshot in the capacity calculation.
      // A v2 append must not push the merged recovery set over the legacy limit.
      const pending = await this.load(sessionId, documentId);
      const acknowledged = await this.acknowledgedOperationIds(sessionId, documentId);
      const alreadyPending = pending.some((item) => item.operationId === operation.operationId);
      if (!alreadyPending && !acknowledged.has(operation.operationId)) {
        const pendingBytes = pending.reduce((total, item) => total + item.bytes.byteLength, 0);
        if (pendingBytes + operation.bytes.byteLength > MAX_PENDING_BYTES) {
          throw new RangeError("Local document recovery journal would exceed the 16 MiB pending limit.");
        }
      }
      await this.writeImmutableRecord(this.path.join(base, "operations"), operation.operationId + ".json", {
        schemaVersion: 2, kind: "operation", sessionId, documentId,
        operationId: operation.operationId,
        updateBase64: Buffer.from(operation.bytes).toString("base64")
      });
    });
  }

  async acknowledgeOperation(sessionId, documentId, operationId) {
    validateIdentity(sessionId, documentId);
    if (typeof operationId !== "string" || !UUID_PATTERN.test(operationId)) {
      throw new TypeError("A recovery acknowledgement requires a valid operation ID.");
    }
    const base = this.journalV2Path(sessionId, documentId);
    await this.withJournalLock(sessionId, documentId, async () => {
      await this.cleanupJournalV2TemporaryFiles(sessionId, documentId);
      await this.ensureJournalIdentity(sessionId, documentId);
      const acknowledged = await this.acknowledgedOperationIds(sessionId, documentId);
      if (acknowledged.has(operationId)) return; // Idempotent retry after a durable ACK.

      // Accept ACKs only for an operation that is currently part of the merged
      // v1+v2 recovery set. Writing a tombstone for an unknown ID would poison
      // that ID: a later append with the same ID would be hidden on recovery.
      const pending = await this.load(sessionId, documentId);
      if (!pending.some((operation) => operation.operationId === operationId)) {
        throw new Error("Cannot acknowledge an unknown recovery operation; no ACK tombstone was written.");
      }

      await this.writeImmutableRecord(this.path.join(base, "acks"), operationId + ".json", {
        schemaVersion: 2, kind: "ack", sessionId, documentId, operationId
      });
    });
  }

  async acknowledgedOperationIds(sessionId, documentId) {
    const directory = this.path.join(this.journalV2Path(sessionId, documentId), "acks");
    const names = await this.fs.readdir(directory).catch((error) => error.code === "ENOENT" ? [] : Promise.reject(error));
    const ids = new Set();
    for (const name of names) {
      if (name.endsWith(".tmp")) continue;
      if (!name.endsWith(".json") || !UUID_PATTERN.test(name.slice(0, -5))) throw new Error("Local recovery ACK directory contains an invalid filename.");
      const operationId = name.slice(0, -5);
      const record = JSON.parse(await this.fs.readFile(this.path.join(directory, name), "utf8"));
      if (!record || record.schemaVersion !== 2 || record.kind !== "ack" ||
          record.sessionId !== sessionId || record.documentId !== documentId || record.operationId !== operationId) {
        throw new Error("Local recovery ACK record is corrupted or mismatched.");
      }
      ids.add(operationId);
    }
    return ids;
  }

  async cleanupJournalV2TemporaryFiles(sessionId, documentId) {
    // Caller must hold this document's writer lock. Readers never remove
    // temporary files: a slow but live writer may still be preparing one.
    const base = this.journalV2Path(sessionId, documentId);
    await Promise.all([
      this.cleanupV2TemporaryFiles(this.path.join(base, "operations")),
      this.cleanupV2TemporaryFiles(this.path.join(base, "acks"))
    ]);
  }

  async cleanupV2TemporaryFiles(directory, { olderThanMs = 24 * 60 * 60 * 1000, now = Date.now() } = {}) {
    let names;
    try {
      names = await this.fs.readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") return;
      throw error;
    }
    let removed = false;
    for (const entry of names) {
      if (!entry.isFile() || !/^[0-9a-f-]{36}\.json\.[0-9a-f-]{36}\.tmp$/i.test(entry.name)) continue;
      const file = this.path.join(directory, entry.name);
      const stat = await this.fs.stat(file).catch((error) => error.code === "ENOENT" ? null : Promise.reject(error));
      if (!stat || now - stat.mtimeMs < olderThanMs) continue;
      await this.fs.rm(file, { force: true });
      removed = true;
    }
    if (removed) await syncDirectory(this.fs, directory);
  }

  async loadV2(sessionId, documentId) {
    const base = this.journalV2Path(sessionId, documentId);
    try {
      await this.fs.stat(base);
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }

    // A v2 directory is only authoritative when its immutable identity record
    // exists and matches the requested session/document. Never interpret a
    // partially-created or transplanted directory as an empty valid journal.
    let identity;
    try {
      identity = JSON.parse(await this.fs.readFile(this.path.join(base, "identity.json"), "utf8"));
    } catch (error) {
      if (error.code === "ENOENT") {
        const entries = await this.fs.readdir(base);
        // An empty directory can be left by an interrupted lock-only legacy
        // import. A live writer lock or any journal artifact is not empty:
        // do not mistake an in-progress/partial v2 journal for no data.
        if (entries.length === 0) return [];
        if (entries.length === 1 && entries[0] === ".writer-lock") {
          throw new Error("A v2 recovery journal is still being initialized; retry recovery after the writer finishes.");
        }
      }
      throw new Error("A v2 recovery directory is missing or has a corrupted identity record; recovery failed closed.");
    }
    if (!identity || identity.schemaVersion !== 2 || identity.kind !== "identity" ||
        identity.sessionId !== sessionId || identity.documentId !== documentId) {
      throw new Error("A v2 recovery identity record is mismatched; recovery failed closed.");
    }

    const operationsPath = this.path.join(base, "operations");
    const acksPath = this.path.join(base, "acks");
    const [operationNames, ackNames] = await Promise.all([
      this.fs.readdir(operationsPath).catch((error) => error.code === "ENOENT" ? [] : Promise.reject(error)),
      this.fs.readdir(acksPath).catch((error) => error.code === "ENOENT" ? [] : Promise.reject(error))
    ]);
    const acknowledged = new Set();
    for (const name of ackNames) {
      if (name.endsWith(".tmp")) continue;
      if (!name.endsWith(".json") || !UUID_PATTERN.test(name.slice(0, -5))) throw new Error("Local recovery ACK directory contains an invalid filename.");
      const record = JSON.parse(await this.fs.readFile(this.path.join(acksPath, name), "utf8"));
      const operationId = name.slice(0, -5);
      if (!record || record.schemaVersion !== 2 || record.kind !== "ack" ||
          record.sessionId !== sessionId || record.documentId !== documentId || record.operationId !== operationId) {
        throw new Error("Local recovery ACK record is corrupted or mismatched.");
      }
      acknowledged.add(operationId);
    }
    const operations = [];
    const ids = new Set();
    let totalBytes = 0;
    for (const name of operationNames) {
      if (name.endsWith(".tmp")) continue;
      if (!name.endsWith(".json") || !UUID_PATTERN.test(name.slice(0, -5))) throw new Error("Local recovery operation directory contains an invalid filename.");
      const record = JSON.parse(await this.fs.readFile(this.path.join(operationsPath, name), "utf8"));
      const operationId = name.slice(0, -5);
      if (!record || record.schemaVersion !== 2 || record.kind !== "operation" ||
          record.sessionId !== sessionId || record.documentId !== documentId || record.operationId !== operationId ||
          typeof record.updateBase64 !== "string" || !BASE64_PATTERN.test(record.updateBase64)) {
        throw new Error("Local recovery operation record is corrupted or mismatched.");
      }
      const bytes = Buffer.from(record.updateBase64, "base64");
      if (!bytes.length || bytes.toString("base64") !== record.updateBase64) {
        throw new Error("Local recovery operation record contains invalid update bytes.");
      }
      if (ids.has(operationId)) throw new Error("Local recovery contains duplicate operation IDs.");
      ids.add(operationId);
      if (!acknowledged.has(operationId)) {
        totalBytes += bytes.byteLength;
        if (totalBytes > MAX_PENDING_BYTES) throw new RangeError("Local document recovery journal exceeds the 16 MiB limit.");
        operations.push({ operationId, bytes: new Uint8Array(bytes) });
      }
    }
    return operations;
  }

  async load(sessionId, documentId) {
    await this.recoverStaleTemporaryJournal(sessionId, documentId);
    await this.cleanupStaleTemporaryFiles();
    const filePath = this.filePath(sessionId, documentId);
    let legacy = [];
    let raw;
    try {
      raw = await this.fs.readFile(filePath, "utf8");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (raw !== undefined) {
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new Error("Local document recovery journal is corrupted; pending edits were not discarded.");
      }
      legacy = decodeOperations(parsed, sessionId, documentId);
    }
    const acknowledged = await this.acknowledgedOperationIds(sessionId, documentId);
    legacy = legacy.filter((operation) => !acknowledged.has(operation.operationId));
    const v2 = await this.loadV2(sessionId, documentId);
    const byId = new Map(legacy.map((operation) => [operation.operationId, operation]));
    for (const operation of v2) {
      const existing = byId.get(operation.operationId);
      if (existing && Buffer.compare(Buffer.from(existing.bytes), Buffer.from(operation.bytes)) !== 0) {
        throw new Error("Legacy and v2 recovery records conflict for the same operation ID.");
      }
      byId.set(operation.operationId, operation);
    }
    return [...byId.values()];
  }

  async loadConsistent(sessionId, documentId) {
    validateIdentity(sessionId, documentId);
    return this.withJournalLock(sessionId, documentId, async () => {
      const base = this.journalV2Path(sessionId, documentId);
      const identityPath = this.path.join(base, "identity.json");
      try {
        await this.fs.readFile(identityPath, "utf8");
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        // Only an otherwise empty directory may be initialized. Do not bless
        // a partially written operation/ACK directory as an empty journal.
        const entries = await this.fs.readdir(base);
        if (entries.some((name) => name !== ".writer-lock")) {
          throw new Error("A v2 recovery directory is partially initialized; recovery failed closed.");
        }
        await this.ensureJournalIdentity(sessionId, documentId);
      }
      // Append and ACK share this lock, so both v2 listings form one read snapshot.
      return this.load(sessionId, documentId);
    });
  }

  async countOperations(sessionId) {
    if (typeof sessionId !== "string" || !sessionId.trim()) {
      throw new TypeError("A session ID is required to count pending recovery operations.");
    }
    const directory = this.path.join(this.storagePath, "document-recovery");
    let entries;
    try { entries = await this.fs.readdir(directory, { withFileTypes: true }); }
    catch (error) { if (error.code === "ENOENT") return 0; throw error; }
    const documents = new Map();
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const filePath = this.path.join(directory, entry.name);
      const stat = await this.fs.stat(filePath);
      if (stat.size > MAX_EXPORT_ARCHIVE_BYTES) throw new RangeError(`Cannot count oversized recovery journal: ${entry.name} exceeds the 90 MiB safety limit.`);
      let parsed;
      try { parsed = JSON.parse(await this.fs.readFile(filePath, "utf8")); }
      catch { throw new Error(`Cannot count corrupted recovery journal: ${entry.name}. No journal was changed.`); }
      if (!parsed || typeof parsed.sessionId !== "string" || typeof parsed.documentId !== "string") throw new Error(`Cannot count mismatched recovery journal: ${entry.name}. No journal was changed.`);
      validateIdentity(parsed.sessionId, parsed.documentId);
      if (entry.name !== encodeIdentity(parsed.sessionId, parsed.documentId) + ".json") throw new Error(`Cannot count mismatched recovery journal: ${entry.name}. No journal was changed.`);
      if (parsed.sessionId === sessionId) documents.set(JSON.stringify([parsed.sessionId, parsed.documentId]), { sessionId: parsed.sessionId, documentId: parsed.documentId });
    }
    for (const identity of await this.listV2Identities(directory)) {
      if (identity.sessionId === sessionId) documents.set(JSON.stringify([identity.sessionId, identity.documentId]), { sessionId: identity.sessionId, documentId: identity.documentId });
    }
    let total = 0;
    for (const identity of documents.values()) total += (await this.loadConsistent(identity.sessionId, identity.documentId)).length;
    return total;
  }

  async exportAll() {
    const directory = this.path.join(this.storagePath, "document-recovery");
    let entries;
    try { entries = await this.fs.readdir(directory, { withFileTypes: true }); }
    catch (error) { if (error.code === "ENOENT") return { schemaVersion: 1, exportedAt: new Date().toISOString(), journals: [] }; throw error; }
    const documents = new Map();
    let totalSourceBytes = 0;
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const filePath = this.path.join(directory, entry.name);
      const stat = await this.fs.stat(filePath);
      totalSourceBytes += stat.size;
      if (totalSourceBytes > MAX_EXPORT_ARCHIVE_BYTES) throw new RangeError("Local recovery archive exceeds the 90 MiB safety limit. Export a smaller recovery set.");
      let parsed;
      try { parsed = JSON.parse(await this.fs.readFile(filePath, "utf8")); }
      catch { throw new Error(`Cannot export corrupted recovery journal: ${entry.name}. No journal was changed.`); }
      if (!parsed || typeof parsed.sessionId !== "string" || typeof parsed.documentId !== "string" || entry.name !== encodeIdentity(parsed.sessionId, parsed.documentId) + ".json") throw new Error(`Cannot export mismatched recovery journal: ${entry.name}. No journal was changed.`);
      validateIdentity(parsed.sessionId, parsed.documentId);
      documents.set(JSON.stringify([parsed.sessionId, parsed.documentId]), { sessionId: parsed.sessionId, documentId: parsed.documentId, updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : null });
    }
    for (const identity of await this.listV2Identities(directory)) {
      const key = JSON.stringify([identity.sessionId, identity.documentId]);
      if (!documents.has(key)) documents.set(key, { sessionId: identity.sessionId, documentId: identity.documentId, updatedAt: null });
    }
    const journals = [];
    let totalExportBytes = 0;
    for (const identity of documents.values()) {
      const operations = await this.loadConsistent(identity.sessionId, identity.documentId);
      totalExportBytes += operations.reduce((total, operation) => total + operation.bytes.byteLength, 0);
      if (totalExportBytes > MAX_EXPORT_BYTES) throw new RangeError("Local recovery export exceeds the 64 MiB safety limit. Export smaller recovery sets separately.");
      if (operations.length === 0) continue;
      journals.push({ sessionId: identity.sessionId, documentId: identity.documentId, updatedAt: identity.updatedAt ?? new Date().toISOString(), operations: operations.map((operation) => ({ operationId: operation.operationId, updateBase64: Buffer.from(operation.bytes).toString("base64") })) });
    }
    return { schemaVersion: 1, exportedAt: new Date().toISOString(), journals };
  }

  async importJournal(archive, sessionId, documentId) {
    validateIdentity(sessionId, documentId);
    if (!archive || archive.schemaVersion !== SCHEMA_VERSION || !Array.isArray(archive.journals)) {
      throw new Error("Recovery archive has an unsupported format.");
    }
    const matches = archive.journals.filter((journal) =>
      journal && journal.sessionId === sessionId && journal.documentId === documentId
    );
    if (matches.length !== 1) {
      throw new Error("Recovery archive must contain exactly one journal matching the selected session and document.");
    }
    const journal = matches[0];
    const operations = decodeOperations({
      schemaVersion: SCHEMA_VERSION,
      sessionId,
      documentId,
      operations: journal.operations
    }, sessionId, documentId);
    if (new Set(operations.map((operation) => operation.operationId)).size !== operations.length) {
      throw new Error("Recovery journal contains duplicate operation IDs.");
    }
    if (operations.length === 0) throw new Error("The selected recovery journal contains no pending operations.");

    const destination = this.filePath(sessionId, documentId);
    await this.withJournalLock(sessionId, documentId, async () => {
      // Import and every v2 mutation share this lock. Check both formats only
      // after acquiring it, so an append cannot create a v2 journal between
      // the existence check and the exclusive v1 snapshot publication.
      try {
        await this.fs.access(this.path.join(this.journalV2Path(sessionId, documentId), "identity.json"));
        throw new Error("A local recovery journal already exists for this session and document. Import was not applied.");
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      try {
        await this.fs.access(destination);
        throw new Error("A local recovery journal already exists for this session and document. Import was not applied.");
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      // The lock itself creates the v2 directory. Publish its identity
      // before the legacy snapshot so subsequent readers can distinguish this
      // intentional mixed-format journal from a partial v2 initialization.
      await this.ensureJournalIdentity(sessionId, documentId);
      try {
        await this.save(sessionId, documentId, operations, { exclusive: true });
      } catch (error) {
        // Keep the identity if the legacy snapshot was committed despite a
        // later durability error; otherwise remove the empty marker so a
        // retry can safely import again.
        const committed = await this.fs.access(destination).then(() => true, (readError) => {
          if (readError.code === "ENOENT") return false;
          throw readError;
        });
        if (!committed) {
          await this.fs.rm(this.path.join(this.journalV2Path(sessionId, documentId), "identity.json"), { force: true });
        }
        throw error;
      }
    });
    return { importedOperations: operations.length, importedBytes: operations.reduce((total, item) => total + item.bytes.byteLength, 0) };
  }

  async save(sessionId, documentId, operations, { exclusive = false } = {}) {
    const filePath = this.filePath(sessionId, documentId);
    if (!Array.isArray(operations)) throw new TypeError("Pending document operations must be an array.");
    if (operations.length === 0) {
      await this.fs.rm(filePath, { force: true });
      await syncDirectory(this.fs, this.path.dirname(filePath));
      return;
    }
    let totalBytes = 0;
    const operationIds = new Set();
    const serialized = operations.map((item) => {
      if (!item || typeof item.operationId !== "string" || !UUID_PATTERN.test(item.operationId) ||
          !(item.bytes instanceof Uint8Array) || item.bytes.byteLength === 0) {
        throw new TypeError("A pending document operation is invalid.");
      }
      if (operationIds.has(item.operationId)) {
        throw new TypeError("Pending document operations contain duplicate operation IDs.");
      }
      operationIds.add(item.operationId);
      totalBytes += item.bytes.byteLength;
      if (totalBytes > MAX_PENDING_BYTES) throw new RangeError("Pending document updates exceed the 16 MiB limit.");
      return { operationId: item.operationId, updateBase64: Buffer.from(item.bytes).toString("base64") };
    });
    const data = JSON.stringify({
      schemaVersion: SCHEMA_VERSION,
      sessionId,
      documentId,
      updatedAt: new Date().toISOString(),
      operations: serialized
    });
    await this.fs.mkdir(this.path.dirname(filePath), { recursive: true });
    const temporaryPath = filePath + "." + randomUUID() + ".tmp";
    let handle;
    try {
      handle = await this.fs.open(temporaryPath, "wx", 0o600);
      await handle.writeFile(data, "utf8");
      await handle.sync();
      await handle.close();
      handle = null;
      if (exclusive) {
        await this.fs.link(temporaryPath, filePath);
        await this.fs.rm(temporaryPath, { force: true }).catch(() => {});
      } else {
        await this.fs.rename(temporaryPath, filePath);
      }
      // Persist the directory entry after the atomic link/rename so a sudden
      // power loss is less likely to roll back the journal's filename update.
      await syncDirectory(this.fs, this.path.dirname(filePath));
    } catch (error) {
      await handle?.close().catch(() => {});
      await this.fs.rm(temporaryPath, { force: true }).catch(() => {});
      throw error;
    }
  }
}

module.exports = { DocumentRecoveryStore, MAX_PENDING_BYTES, MAX_EXPORT_BYTES, MAX_EXPORT_ARCHIVE_BYTES };
