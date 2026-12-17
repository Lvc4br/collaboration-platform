import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { DocumentRecoveryStore } = require("../src/document-recovery-store.js");

async function withStore(callback) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "collaboration-recovery-"));
  try {
    await callback(new DocumentRecoveryStore({ storagePath: root }), root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

test("recovery journal atomically persists pending updates and stable operation IDs", async () => {
  await withStore(async (store) => {
    const sessionId = randomUUID();
    const documentId = "src/main.js";
    const operations = [
      { operationId: randomUUID(), bytes: new Uint8Array([1, 2, 3, 4]) },
      { operationId: randomUUID(), bytes: new Uint8Array([5, 6, 7]) }
    ];
    await store.save(sessionId, documentId, operations);
    const restored = await store.load(sessionId, documentId);
    assert.equal(restored.length, 2);
    assert.equal(restored[0].operationId, operations[0].operationId);
    assert.deepEqual([...restored[0].bytes], [...operations[0].bytes]);
    assert.equal(restored[1].operationId, operations[1].operationId);
    assert.deepEqual([...restored[1].bytes], [...operations[1].bytes]);
  });
});

test("empty recovery journal removes the persisted document queue", async () => {
  await withStore(async (store) => {
    const sessionId = randomUUID();
    const documentId = "src/empty.js";
    await store.save(sessionId, documentId, [
      { operationId: randomUUID(), bytes: new Uint8Array([9]) }
    ]);
    await store.save(sessionId, documentId, []);
    assert.deepEqual(await store.load(sessionId, documentId), []);
  });
});

test("recovery journals are isolated by session and document identity", async () => {
  await withStore(async (store) => {
    const sessionA = randomUUID();
    const sessionB = randomUUID();
    const documentId = "src/shared.js";
    const operation = { operationId: randomUUID(), bytes: new Uint8Array([42]) };
    await store.save(sessionA, documentId, [operation]);
    assert.deepEqual(await store.load(sessionB, documentId), []);
    assert.deepEqual(await store.load(sessionA, "src/other.js"), []);
    assert.equal((await store.load(sessionA, documentId))[0].operationId, operation.operationId);
  });
});

test("corrupt recovery data fails closed instead of silently dropping pending edits", async () => {
  await withStore(async (store, root) => {
    const sessionId = randomUUID();
    const documentId = "src/corrupt.js";
    const filePath = store.filePath(sessionId, documentId);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, "{not-json", "utf8");
    await assert.rejects(store.load(sessionId, documentId), /corrupted/);
  });
});

test("recovery journal rejects invalid operation IDs and oversized pending state", async () => {
  await withStore(async (store) => {
    const sessionId = randomUUID();
    await assert.rejects(
      store.save(sessionId, "src/invalid.js", [{ operationId: "not-a-uuid", bytes: new Uint8Array([1]) }]),
      /invalid/
    );
    await assert.rejects(
      store.save(sessionId, "src/large.js", [{ operationId: randomUUID(), bytes: new Uint8Array(16 * 1024 * 1024 + 1) }]),
      /16 MiB/
    );
  });
});


test("exports all recovery journals without modifying or deleting source journals", async () => {
  await withStore(async (store) => {
    const sessionA = randomUUID();
    const sessionB = randomUUID();
    const operationA = { operationId: randomUUID(), bytes: new Uint8Array([1, 2, 3]) };
    const operationB = { operationId: randomUUID(), bytes: new Uint8Array([4, 5, 6]) };
    await store.save(sessionA, "src/a.js", [operationA]);
    await store.save(sessionB, "src/b.js", [operationB]);

    const exported = await store.exportAll();
    assert.equal(exported.schemaVersion, 1);
    assert.equal(exported.journals.length, 2);
    const first = exported.journals.find((journal) => journal.sessionId === sessionA);
    const second = exported.journals.find((journal) => journal.sessionId === sessionB);
    assert.equal(first.operations[0].operationId, operationA.operationId);
    assert.deepEqual([...Buffer.from(first.operations[0].updateBase64, "base64")], [1, 2, 3]);
    assert.equal(second.operations[0].operationId, operationB.operationId);
    assert.deepEqual([...Buffer.from(second.operations[0].updateBase64, "base64")], [4, 5, 6]);

    assert.equal((await store.load(sessionA, "src/a.js")).length, 1);
    assert.equal((await store.load(sessionB, "src/b.js")).length, 1);
  });
});

test("recovery export fails closed when any journal is corrupted", async () => {
  await withStore(async (store, root) => {
    const sessionId = randomUUID();
    const documentId = "src/corrupt-export.js";
    await fs.mkdir(path.join(root, "document-recovery"), { recursive: true });
    await fs.writeFile(store.filePath(sessionId, documentId), "{broken", "utf8");
    await assert.rejects(store.exportAll(), /Cannot export corrupted recovery journal/);
    assert.equal(await fs.readFile(store.filePath(sessionId, documentId), "utf8"), "{broken");
  });
});


test("recovery export rejects oversized source journals before reading them", async () => {
  await withStore(async (store, root) => {
    const sessionId = randomUUID();
    const documentId = "src/oversized-export.js";
    const filePath = store.filePath(sessionId, documentId);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, "");
    await fs.truncate(filePath, 90 * 1024 * 1024 + 1);
    await assert.rejects(store.exportAll(), /90 MiB safety limit/);
  });
});

test("recovery export has an aggregate memory safety bound", async () => {
  const source = await fs.readFile(new URL("../src/document-recovery-store.js", import.meta.url), "utf8");
  assert.match(source, /MAX_EXPORT_BYTES = 64 \* 1024 \* 1024/);
  assert.match(source, /totalExportBytes > MAX_EXPORT_BYTES/);
});


test("imports a matching recovery journal without overwriting existing local data", async () => {
  await withStore(async (store) => {
    const sessionId = randomUUID();
    const documentId = "src/imported.js";
    const operation = { operationId: randomUUID(), bytes: new Uint8Array([7, 8, 9]) };
    const archive = {
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      journals: [{
        sessionId,
        documentId,
        updatedAt: new Date().toISOString(),
        operations: [{
          operationId: operation.operationId,
          updateBase64: Buffer.from(operation.bytes).toString("base64")
        }]
      }]
    };

    const result = await store.importJournal(archive, sessionId, documentId);
    assert.equal(result.importedOperations, 1);
    assert.equal(result.importedBytes, 3);
    const restored = await store.load(sessionId, documentId);
    assert.equal(restored[0].operationId, operation.operationId);
    assert.deepEqual([...restored[0].bytes], [7, 8, 9]);

    await assert.rejects(store.importJournal(archive, sessionId, documentId), /already exists/);
    assert.deepEqual([...(await store.load(sessionId, documentId))[0].bytes], [7, 8, 9]);
  });
});

test("rejects recovery archive journals belonging to another session", async () => {
  await withStore(async (store) => {
    const archiveSession = randomUUID();
    const targetSession = randomUUID();
    const documentId = "src/wrong-session.js";
    const archive = {
      schemaVersion: 1,
      journals: [{
        sessionId: archiveSession,
        documentId,
        operations: [{ operationId: randomUUID(), updateBase64: Buffer.from([1]).toString("base64") }]
      }]
    };
    await assert.rejects(store.importJournal(archive, targetSession, documentId), /exactly one journal matching/);
    assert.deepEqual(await store.load(targetSession, documentId), []);
  });
});


test("syncs the recovery directory after atomic journal replacement and deletion", async () => {
  await withStore(async (_store, root) => {
    const events = [];
    const fsImpl = new Proxy(fs, {
      get(target, property) {
        if (property === "open") {
          return async (filePath, ...args) => {
            events.push("open:" + (filePath === path.join(root, "document-recovery") ? "directory" : "file"));
            const handle = await fs.open(filePath, ...args);
            return {
              async writeFile(...writeArgs) { return handle.writeFile(...writeArgs); },
              async sync() {
                events.push("sync:" + (filePath === path.join(root, "document-recovery") ? "directory" : "file"));
                return handle.sync();
              },
              async close() { return handle.close(); }
            };
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      }
    });
    const store = new DocumentRecoveryStore({ storagePath: root, fsImpl });
    const sessionId = randomUUID();
    const documentId = "src/durable.js";
    await store.save(sessionId, documentId, [{ operationId: randomUUID(), bytes: new Uint8Array([1, 2, 3]) }]);
    const fileSync = events.indexOf("sync:file");
    const directorySync = events.indexOf("sync:directory");
    assert.ok(fileSync >= 0);
    assert.ok(directorySync > fileSync, "directory entry must be synced after file contents");

    events.length = 0;
    await store.save(sessionId, documentId, []);
    assert.ok(events.includes("sync:directory"), "journal deletion must also sync the directory");
    assert.deepEqual(await store.load(sessionId, documentId), []);
  });
});

test("directory fsync unsupported by the platform does not break journal persistence", async () => {
  await withStore(async (_store, root) => {
    const fsImpl = new Proxy(fs, {
      get(target, property) {
        if (property === "open") {
          return async (filePath, ...args) => {
            if (filePath === path.join(root, "document-recovery")) {
              const error = new Error("directory handles are unsupported");
              error.code = "EPERM";
              throw error;
            }
            return fs.open(filePath, ...args);
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      }
    });
    const store = new DocumentRecoveryStore({ storagePath: root, fsImpl });
    const sessionId = randomUUID();
    const documentId = "src/platform.js";
    await store.save(sessionId, documentId, [{ operationId: randomUUID(), bytes: new Uint8Array([4]) }]);
    assert.equal((await store.load(sessionId, documentId)).length, 1);
  });
});


test("removes only abandoned recovery temp files older than the safety window", async () => {
  await withStore(async (store, root) => {
    const directory = path.join(root, "document-recovery");
    await fs.mkdir(directory, { recursive: true });
    const sessionId = randomUUID();
    const documentId = "src/temp-cleanup.js";
    const journalBase = path.basename(store.filePath(sessionId, documentId), ".json");
    const staleName = journalBase + "." + randomUUID() + ".tmp";
    const freshName = journalBase + "." + randomUUID() + ".tmp";
    const unrelatedName = "notes.tmp";
    await fs.writeFile(path.join(directory, staleName), "abandoned");
    await fs.writeFile(path.join(directory, freshName), "active-ish");
    await fs.writeFile(path.join(directory, unrelatedName), "keep");
    const now = Date.now();
    await fs.utimes(path.join(directory, staleName), new Date(now - 48 * 60 * 60 * 1000), new Date(now - 48 * 60 * 60 * 1000));

    const removed = await store.cleanupStaleTemporaryFiles({ now, olderThanMs: 24 * 60 * 60 * 1000 });
    assert.equal(removed, 1);
    await assert.rejects(fs.access(path.join(directory, staleName)), { code: "ENOENT" });
    assert.equal(await fs.readFile(path.join(directory, freshName), "utf8"), "active-ish");
    assert.equal(await fs.readFile(path.join(directory, unrelatedName), "utf8"), "keep");
  });
});

test("loading a recovery journal cleans stale temp files without changing the committed journal", async () => {
  await withStore(async (store, root) => {
    const sessionId = randomUUID();
    const documentId = "src/committed.js";
    const operation = { operationId: randomUUID(), bytes: new Uint8Array([3, 2, 1]) };
    await store.save(sessionId, documentId, [operation]);
    const directory = path.join(root, "document-recovery");
    const staleName = path.basename(store.filePath(sessionId, documentId), ".json") + "." + randomUUID() + ".tmp";
    await fs.writeFile(path.join(directory, staleName), "partial");
    const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
    await fs.utimes(path.join(directory, staleName), old, old);

    const restored = await store.load(sessionId, documentId);
    assert.equal(restored[0].operationId, operation.operationId);
    assert.deepEqual([...restored[0].bytes], [3, 2, 1]);
    await assert.rejects(fs.access(path.join(directory, staleName)), { code: "ENOENT" });
  });
});


test("counts pending operations by session without materializing the export archive", async () => {
  await withStore(async (store) => {
    const sessionA = randomUUID();
    const sessionB = randomUUID();
    await store.save(sessionA, "src/one.js", [
      { operationId: randomUUID(), bytes: new Uint8Array([1]) },
      { operationId: randomUUID(), bytes: new Uint8Array([2]) }
    ]);
    await store.save(sessionA, "src/two.js", [
      { operationId: randomUUID(), bytes: new Uint8Array([3]) }
    ]);
    await store.save(sessionB, "src/other.js", [
      { operationId: randomUUID(), bytes: new Uint8Array([4]) }
    ]);
    assert.equal(await store.countOperations(sessionA), 3);
    assert.equal(await store.countOperations(sessionB), 1);
    assert.equal(await store.countOperations(randomUUID()), 0);
  });
});

test("pending operation counting fails closed on corrupted recovery journals", async () => {
  await withStore(async (store, root) => {
    const sessionId = randomUUID();
    const documentId = "src/count-corrupt.js";
    const filePath = store.filePath(sessionId, documentId);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, "{broken", "utf8");
    await assert.rejects(store.countOperations(sessionId), /Cannot count corrupted recovery journal/);
  });
});


test("recovery journal rejects duplicate operation IDs when saving", async () => {
  await withStore(async (store) => {
    const sessionId = randomUUID();
    const operationId = randomUUID();
    await assert.rejects(
      store.save(sessionId, "src/duplicate-save.js", [
        { operationId, bytes: new Uint8Array([1]) },
        { operationId, bytes: new Uint8Array([2]) }
      ]),
      /duplicate operation IDs/
    );
    assert.deepEqual(await store.load(sessionId, "src/duplicate-save.js"), []);
  });
});

test("recovery journal fails closed when restored data repeats an operation ID", async () => {
  await withStore(async (store, root) => {
    const sessionId = randomUUID();
    const documentId = "src/duplicate-restore.js";
    const filePath = store.filePath(sessionId, documentId);
    const operationId = randomUUID();
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const journal = {
      schemaVersion: 1,
      sessionId,
      documentId,
      updatedAt: new Date().toISOString(),
      operations: [
        { operationId, updateBase64: Buffer.from([1]).toString("base64") },
        { operationId, updateBase64: Buffer.from([2]).toString("base64") }
      ]
    };
    const raw = JSON.stringify(journal);
    await fs.writeFile(filePath, raw, "utf8");
    await assert.rejects(store.load(sessionId, documentId), /duplicate operation IDs/);
    assert.equal(await fs.readFile(filePath, "utf8"), raw, "corrupt journal must remain available for manual recovery");
  });
});


test("restores a complete abandoned journal temp file when no committed journal exists", async () => {
  await withStore(async (store, root) => {
    const sessionId = randomUUID();
    const documentId = "src/abandoned-write.js";
    const committedPath = store.filePath(sessionId, documentId);
    const directory = path.dirname(committedPath);
    await fs.mkdir(directory, { recursive: true });
    const operation = { operationId: randomUUID(), bytes: new Uint8Array([8, 5, 3, 1]) };
    const temporaryPath = committedPath + "." + randomUUID() + ".tmp";
    await fs.writeFile(temporaryPath, JSON.stringify({
      schemaVersion: 1,
      sessionId,
      documentId,
      updatedAt: new Date().toISOString(),
      operations: [{
        operationId: operation.operationId,
        updateBase64: Buffer.from(operation.bytes).toString("base64")
      }]
    }), "utf8");
    const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
    await fs.utimes(temporaryPath, old, old);

    const restored = await store.load(sessionId, documentId);
    assert.equal(restored.length, 1);
    assert.equal(restored[0].operationId, operation.operationId);
    assert.deepEqual([...restored[0].bytes], [8, 5, 3, 1]);
    await assert.rejects(fs.access(temporaryPath), { code: "ENOENT" });
    assert.equal((await fs.stat(committedPath)).isFile(), true);
  });
});

test("a committed recovery journal always wins over a valid abandoned temp file", async () => {
  await withStore(async (store, root) => {
    const sessionId = randomUUID();
    const documentId = "src/committed-wins.js";
    const committed = { operationId: randomUUID(), bytes: new Uint8Array([1, 1]) };
    const abandoned = { operationId: randomUUID(), bytes: new Uint8Array([2, 2]) };
    await store.save(sessionId, documentId, [committed]);
    const committedPath = store.filePath(sessionId, documentId);
    const temporaryPath = committedPath + "." + randomUUID() + ".tmp";
    await fs.writeFile(temporaryPath, JSON.stringify({
      schemaVersion: 1,
      sessionId,
      documentId,
      updatedAt: new Date().toISOString(),
      operations: [{
        operationId: abandoned.operationId,
        updateBase64: Buffer.from(abandoned.bytes).toString("base64")
      }]
    }), "utf8");
    const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
    await fs.utimes(temporaryPath, old, old);

    const restored = await store.load(sessionId, documentId);
    assert.deepEqual([...restored[0].bytes], [1, 1]);
    await assert.rejects(fs.access(temporaryPath), { code: "ENOENT" });
  });
});

test("corrupt abandoned recovery temp files fail closed and remain available", async () => {
  await withStore(async (store, root) => {
    const sessionId = randomUUID();
    const documentId = "src/corrupt-abandoned.js";
    const committedPath = store.filePath(sessionId, documentId);
    await fs.mkdir(path.dirname(committedPath), { recursive: true });
    const temporaryPath = committedPath + "." + randomUUID() + ".tmp";
    await fs.writeFile(temporaryPath, "{truncated", "utf8");
    const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
    await fs.utimes(temporaryPath, old, old);

    await assert.rejects(store.load(sessionId, documentId), /temporary file is corrupted or mismatched/);
    assert.equal(await fs.readFile(temporaryPath, "utf8"), "{truncated");
    await assert.rejects(fs.access(committedPath), { code: "ENOENT" });
  });
});

test("multiple abandoned recovery temps are not arbitrarily selected", async () => {
  await withStore(async (store) => {
    const sessionId = randomUUID();
    const documentId = "src/ambiguous-abandoned.js";
    const committedPath = store.filePath(sessionId, documentId);
    const operationId = randomUUID();
    const payload = JSON.stringify({
      schemaVersion: 1,
      sessionId,
      documentId,
      updatedAt: new Date().toISOString(),
      operations: [{ operationId, updateBase64: Buffer.from([4]).toString("base64") }]
    });
    const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
    for (let index = 0; index < 2; index += 1) {
      const temporaryPath = committedPath + "." + randomUUID() + ".tmp";
      await fs.writeFile(temporaryPath, payload, "utf8");
      await fs.utimes(temporaryPath, old, old);
    }
    await assert.rejects(store.load(sessionId, documentId), /Multiple abandoned recovery temporary files/);
    assert.deepEqual((await fs.readdir(path.dirname(committedPath))).filter((name) => name.endsWith(".tmp")).length, 2);
  });
});


test("independent recovery stores preserve concurrent immutable operations", async () => {
  await withStore(async (_store, root) => {
    const first = new DocumentRecoveryStore({ storagePath: root });
    const second = new DocumentRecoveryStore({ storagePath: root });
    const sessionId = randomUUID();
    const documentId = "src/multi-window.js";
    const operationA = { operationId: randomUUID(), bytes: new Uint8Array([1, 2, 3]) };
    const operationB = { operationId: randomUUID(), bytes: new Uint8Array([4, 5, 6]) };

    await Promise.all([
      first.appendOperation(sessionId, documentId, operationA),
      second.appendOperation(sessionId, documentId, operationB)
    ]);

    const restored = await first.load(sessionId, documentId);
    assert.deepEqual(new Set(restored.map((item) => item.operationId)), new Set([
      operationA.operationId, operationB.operationId
    ]));
  });
});

test("v2 readers preserve old temp files until a writer lock is held", async () => {
  await withStore(async (store) => {
    const sessionId = randomUUID();
    const documentId = "src/v2-temp-reader-race.js";
    const first = { operationId: randomUUID(), bytes: new Uint8Array([81]) };
    await store.appendOperation(sessionId, documentId, first);

    const operationsPath = path.join(store.journalV2Path(sessionId, documentId), "operations");
    const staleTemp = path.join(operationsPath, randomUUID() + ".json." + randomUUID() + ".tmp");
    await fs.writeFile(staleTemp, "partial writer payload", "utf8");
    const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
    await fs.utimes(staleTemp, old, old);

    const restored = await store.load(sessionId, documentId);
    assert.deepEqual(restored.map((item) => item.operationId), [first.operationId]);
    assert.equal(await fs.readFile(staleTemp, "utf8"), "partial writer payload",
      "a read-only load must not delete a potentially active writer's temp file");

    await store.appendOperation(sessionId, documentId, {
      operationId: randomUUID(),
      bytes: new Uint8Array([82])
    });
    await assert.rejects(fs.access(staleTemp), { code: "ENOENT" },
      "the next exclusive writer may clean stale temp files while holding the lock");
  });
});

test("v2 operation filenames must contain canonical UUIDs", async () => {
  await withStore(async (store) => {
    const sessionId = randomUUID();
    const documentId = "src/invalid-operation-filename.js";
    await store.appendOperation(sessionId, documentId, {
      operationId: randomUUID(), bytes: new Uint8Array([1, 2, 3])
    });
    const invalidId = "a".repeat(36);
    const operationsPath = path.join(store.journalV2Path(sessionId, documentId), "operations");
    await fs.writeFile(path.join(operationsPath, invalidId + ".json"), JSON.stringify({
      schemaVersion: 2, kind: "operation", sessionId, documentId,
      operationId: invalidId, updateBase64: Buffer.from([4]).toString("base64")
    }));
    await assert.rejects(store.load(sessionId, documentId), /operation directory contains an invalid filename/);
  });
});

test("v2 ACK filenames must contain canonical UUIDs", async () => {
  await withStore(async (store) => {
    const sessionId = randomUUID();
    const documentId = "src/invalid-ack-filename.js";
    const operationId = randomUUID();
    await store.appendOperation(sessionId, documentId, {
      operationId, bytes: new Uint8Array([1, 2, 3])
    });
    const invalidId = "a".repeat(36);
    const acksPath = path.join(store.journalV2Path(sessionId, documentId), "acks");
    await fs.mkdir(acksPath, { recursive: true });
    await fs.writeFile(path.join(acksPath, invalidId + ".json"), JSON.stringify({
      schemaVersion: 2, kind: "ack", sessionId, documentId, operationId: invalidId
    }));
    await assert.rejects(store.load(sessionId, documentId), /ACK directory contains an invalid filename/);
  });
});

test("ACK tombstones prevent stale legacy snapshots from resurrecting acknowledged edits", async () => {
  await withStore(async (store) => {
    const sessionId = randomUUID();
    const documentId = "src/ack-tombstone.js";
    const acknowledged = { operationId: randomUUID(), bytes: new Uint8Array([8, 9]) };
    const stillPending = { operationId: randomUUID(), bytes: new Uint8Array([10, 11]) };

    await store.save(sessionId, documentId, [acknowledged, stillPending]);
    await store.acknowledgeOperation(sessionId, documentId, acknowledged.operationId);

    const restored = await store.load(sessionId, documentId);
    assert.deepEqual(restored.map((item) => item.operationId), [stillPending.operationId]);
  });
});

test("immutable recovery records reject conflicting payloads for the same operation ID", async () => {
  await withStore(async (store) => {
    const sessionId = randomUUID();
    const documentId = "src/conflicting-operation.js";
    const operationId = randomUUID();
    await store.appendOperation(sessionId, documentId, { operationId, bytes: new Uint8Array([1]) });
    await assert.rejects(
      store.appendOperation(sessionId, documentId, { operationId, bytes: new Uint8Array([2]) }),
      /Conflicting immutable recovery record/
    );
    assert.deepEqual([...(await store.load(sessionId, documentId))[0].bytes], [1]);
  });
});


test("v2 pending operations are included in recovery counts and exports", async () => {
  await withStore(async (store) => {
    const sessionId = randomUUID();
    const documentId = "src/v2-export.js";
    const pending = { operationId: randomUUID(), bytes: new Uint8Array([12, 13, 14]) };
    const acknowledged = { operationId: randomUUID(), bytes: new Uint8Array([15]) };
    await Promise.all([
      store.appendOperation(sessionId, documentId, pending),
      store.appendOperation(sessionId, documentId, acknowledged)
    ]);
    await store.acknowledgeOperation(sessionId, documentId, acknowledged.operationId);

    assert.equal(await store.countOperations(sessionId), 1);
    const archive = await store.exportAll();
    assert.equal(archive.journals.length, 1);
    assert.equal(archive.journals[0].sessionId, sessionId);
    assert.equal(archive.journals[0].documentId, documentId);
    assert.deepEqual(archive.journals[0].operations.map((item) => item.operationId), [pending.operationId]);
  });
});


test("mixed legacy and v2 recovery exports merge pending IDs and honor ACK tombstones", async () => {
  await withStore(async (store) => {
    const sessionId = randomUUID();
    const documentId = "src/mixed-journal.js";
    const acknowledged = { operationId: randomUUID(), bytes: new Uint8Array([21]) };
    const legacyPending = { operationId: randomUUID(), bytes: new Uint8Array([22]) };
    const v2Pending = { operationId: randomUUID(), bytes: new Uint8Array([23]) };

    await store.save(sessionId, documentId, [acknowledged, legacyPending]);
    await store.appendOperation(sessionId, documentId, v2Pending);
    await store.acknowledgeOperation(sessionId, documentId, acknowledged.operationId);

    assert.equal(await store.countOperations(sessionId), 2);
    const archive = await store.exportAll();
    assert.equal(archive.journals.length, 1);
    assert.deepEqual(new Set(archive.journals[0].operations.map((item) => item.operationId)), new Set([
      legacyPending.operationId, v2Pending.operationId
    ]));
  });
});


test("concurrent stores treat identical operation IDs and payloads as idempotent", async () => {
  await withStore(async (_store, root) => {
    const first = new DocumentRecoveryStore({ storagePath: root });
    const second = new DocumentRecoveryStore({ storagePath: root });
    const sessionId = randomUUID();
    const documentId = "src/idempotent-operation.js";
    const operation = { operationId: randomUUID(), bytes: new Uint8Array([31, 32, 33]) };
    await Promise.all([
      first.appendOperation(sessionId, documentId, operation),
      second.appendOperation(sessionId, documentId, operation)
    ]);
    const restored = await first.load(sessionId, documentId);
    assert.equal(restored.length, 1);
    assert.deepEqual([...restored[0].bytes], [31, 32, 33]);
  });
});


test("v2 reconstruction fails closed when its identity record is missing or mismatched", async () => {
  await withStore(async (store, root) => {
    const sessionId = randomUUID();
    const documentId = "src/v2-identity-integrity.js";
    const base = store.journalV2Path(sessionId, documentId);
    await fs.mkdir(path.join(base, "operations"), { recursive: true });
    await assert.rejects(store.loadV2(sessionId, documentId), /missing or has a corrupted identity record/);

    await fs.writeFile(path.join(base, "identity.json"), JSON.stringify({
      schemaVersion: 2,
      kind: "identity",
      sessionId,
      documentId: "src/another-document.js"
    }), "utf8");
    await assert.rejects(store.loadV2(sessionId, documentId), /identity record is mismatched/);
  });
});


test("repeated durable ACK writes are idempotent", async () => {
  await withStore(async (store) => {
    const sessionId = randomUUID();
    const documentId = "src/repeated-ack.js";
    const operationId = randomUUID();
    await store.appendOperation(sessionId, documentId, {
      operationId,
      bytes: new Uint8Array([41, 42])
    });
    await Promise.all([
      store.acknowledgeOperation(sessionId, documentId, operationId),
      store.acknowledgeOperation(sessionId, documentId, operationId)
    ]);
    assert.deepEqual(await store.load(sessionId, documentId), []);
    const ackNames = await fs.readdir(path.join(store.journalV2Path(sessionId, documentId), "acks"));
    assert.deepEqual(ackNames.filter((name) => name.endsWith(".json")), [operationId + ".json"]);
  });
});

test("journal import and concurrent append are linearized by the same writer lock", async () => {
  await withStore(async (store) => {
    const sessionId = randomUUID();
    const documentId = "src/import-append-race.js";
    const imported = { operationId: randomUUID(), bytes: new Uint8Array([61]) };
    const appended = { operationId: randomUUID(), bytes: new Uint8Array([62]) };
    const archive = {
      schemaVersion: 1,
      journals: [{
        sessionId,
        documentId,
        operations: [{
          operationId: imported.operationId,
          updateBase64: Buffer.from(imported.bytes).toString("base64")
        }]
      }]
    };

    let entered;
    let release;
    const enteredLock = new Promise((resolve) => { entered = resolve; });
    const holdLock = new Promise((resolve) => { release = resolve; });
    const blocker = store.withJournalLock(sessionId, documentId, async () => {
      entered();
      await holdLock;
    });
    await enteredLock;

    const importing = store.importJournal(archive, sessionId, documentId);
    const appending = store.appendOperation(sessionId, documentId, appended);
    release();
    await blocker;
    const result = await importing;
    await appending;

    assert.equal(result.importedOperations, 1);
    const restored = await store.load(sessionId, documentId);
    assert.deepEqual(new Set(restored.map((item) => item.operationId)), new Set([
      imported.operationId, appended.operationId
    ]));
  });
});

test("journal import refuses to write when a v2 identity already exists", async () => {
  await withStore(async (store) => {
    const sessionId = randomUUID();
    const documentId = "src/import-over-v2.js";
    const pending = { operationId: randomUUID(), bytes: new Uint8Array([51]) };
    const imported = { operationId: randomUUID(), bytes: new Uint8Array([52]) };
    await store.appendOperation(sessionId, documentId, pending);
    const archive = {
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      journals: [{
        sessionId,
        documentId,
        updatedAt: new Date().toISOString(),
        operations: [{
          operationId: imported.operationId,
          updateBase64: Buffer.from(imported.bytes).toString("base64")
        }]
      }]
    };
    await assert.rejects(
      store.importJournal(archive, sessionId, documentId),
      /already exists/
    );
    const restored = await store.load(sessionId, documentId);
    assert.deepEqual(restored.map((item) => item.operationId), [pending.operationId]);
  });
});


test("concurrent writers serialize the aggregate 16 MiB pending-byte limit", async () => {
  await withStore(async (_store, root) => {
    const first = new DocumentRecoveryStore({ storagePath: root });
    const second = new DocumentRecoveryStore({ storagePath: root });
    const sessionId = randomUUID();
    const documentId = "src/concurrent-capacity.js";
    const existing = { operationId: randomUUID(), bytes: new Uint8Array(15 * 1024 * 1024) };
    await first.appendOperation(sessionId, documentId, existing);

    const candidates = [
      { operationId: randomUUID(), bytes: new Uint8Array(1024 * 1024) },
      { operationId: randomUUID(), bytes: new Uint8Array(1024 * 1024) }
    ];
    const outcomes = await Promise.allSettled([
      first.appendOperation(sessionId, documentId, candidates[0]),
      second.appendOperation(sessionId, documentId, candidates[1])
    ]);
    assert.equal(outcomes.filter((result) => result.status === "fulfilled").length, 1);
    assert.equal(outcomes.filter((result) => result.status === "rejected" && /16 MiB pending limit/.test(result.reason.message)).length, 1);
    const restored = await first.load(sessionId, documentId);
    assert.equal(restored.reduce((total, item) => total + item.bytes.byteLength, 0), 16 * 1024 * 1024);
    assert.equal(restored.length, 2);
  });
});


test("journal writer lock times out without stealing another window's lock", async () => {
  await withStore(async (store) => {
    const sessionId = randomUUID();
    const documentId = "src/writer-lock-timeout.js";
    const base = store.journalV2Path(sessionId, documentId);
    const lockPath = path.join(base, ".writer-lock");
    await fs.mkdir(lockPath, { recursive: true });
    await fs.writeFile(path.join(lockPath, "owner.json"), JSON.stringify({ pid: 999999, acquiredAt: new Date().toISOString() }));
    await assert.rejects(
      store.withJournalLock(sessionId, documentId, async () => assert.fail("callback must not run"), {
        timeoutMs: 30,
        retryMs: 5
      }),
      /locked by another writer/
    );
    assert.equal((await fs.stat(lockPath)).isDirectory(), true, "the existing lock must not be removed");
  });
});

test("journal writer lock does not remove a replacement lock it no longer owns", async () => {
  await withStore(async (store) => {
    const sessionId = randomUUID();
    const documentId = "src/writer-lock-ownership.js";
    const lockPath = path.join(store.journalV2Path(sessionId, documentId), ".writer-lock");
    await store.withJournalLock(sessionId, documentId, async () => {
      await fs.rm(lockPath, { recursive: true, force: true });
      await fs.mkdir(lockPath);
      await fs.writeFile(path.join(lockPath, "owner.json"), JSON.stringify({
        token: randomUUID(), pid: 12345, acquiredAt: new Date().toISOString()
      }));
    });
    const replacementOwner = JSON.parse(await fs.readFile(path.join(lockPath, "owner.json"), "utf8"));
    assert.equal(replacementOwner.pid, 12345, "the replacement writer's lock must survive prior owner's cleanup");
  });
});

test("journal writer lock rejects invalid timeout and retry settings", async () => {
  await withStore(async (store) => {
    const sessionId = randomUUID();
    const documentId = "src/writer-lock-options.js";
    for (const options of [
      { timeoutMs: -1 },
      { timeoutMs: Number.POSITIVE_INFINITY },
      { retryMs: 0 },
      { retryMs: 1.5 }
    ]) {
      await assert.rejects(
        store.withJournalLock(sessionId, documentId, async () => assert.fail("callback must not run"), options),
        /timeout must be a non-negative safe integer/
      );
    }
    await assert.rejects(
      fs.access(path.join(store.journalV2Path(sessionId, documentId), ".writer-lock")),
      { code: "ENOENT" }
    );
  });
});

test("journal writer lock propagates callback EEXIST errors and releases the lock", async () => {
  await withStore(async (store) => {
    const sessionId = randomUUID();
    const documentId = "src/writer-lock-callback-error.js";
    const expected = Object.assign(new Error("callback collision"), { code: "EEXIST" });
    let calls = 0;

    await assert.rejects(
      store.withJournalLock(sessionId, documentId, async () => {
        calls += 1;
        throw expected;
      }, { timeoutMs: 30, retryMs: 5 }),
      (error) => error === expected
    );

    assert.equal(calls, 1, "callback must not be retried as if lock acquisition failed");
    await assert.rejects(
      fs.access(path.join(store.journalV2Path(sessionId, documentId), ".writer-lock")),
      { code: "ENOENT" }
    );
  });
});

test("v2 append capacity includes pending operations in a legacy snapshot", async () => {
  await withStore(async (store) => {
    const sessionId = randomUUID();
    const documentId = "src/legacy-capacity.js";
    const legacy = { operationId: randomUUID(), bytes: new Uint8Array(15 * 1024 * 1024) };
    await store.save(sessionId, documentId, [legacy]);

    await assert.rejects(
      store.appendOperation(sessionId, documentId, {
        operationId: randomUUID(),
        bytes: new Uint8Array(1024 * 1024 + 1)
      }),
      /16 MiB pending limit/
    );
    const restored = await store.load(sessionId, documentId);
    assert.equal(restored.length, 1);
    assert.equal(restored[0].operationId, legacy.operationId);
    assert.equal(restored[0].bytes.byteLength, 15 * 1024 * 1024);
  });
});


test("ACK tombstones may refer to operations retained only in a legacy snapshot", async () => {
  await withStore(async (store) => {
    const sessionId = randomUUID();
    const documentId = "src/legacy-ack-only.js";
    const acknowledged = { operationId: randomUUID(), bytes: new Uint8Array([61, 62]) };
    const stillPending = { operationId: randomUUID(), bytes: new Uint8Array([63]) };

    await store.save(sessionId, documentId, [acknowledged, stillPending]);
    // Simulate migration/compatibility history where the ACK is durable but
    // no immutable v2 operation record was ever written for the legacy item.
    await store.acknowledgeOperation(sessionId, documentId, acknowledged.operationId);

    const restored = await store.load(sessionId, documentId);
    assert.deepEqual(restored.map((item) => item.operationId), [stillPending.operationId]);
    assert.deepEqual([...restored[0].bytes], [63]);
  });
});


test("unknown ACKs are rejected without poisoning a future operation with the same ID", async () => {
  await withStore(async (store) => {
    const sessionId = randomUUID();
    const documentId = "src/unknown-ack.js";
    const operationId = randomUUID();

    await assert.rejects(
      store.acknowledgeOperation(sessionId, documentId, operationId),
      /unknown recovery operation/
    );

    const operation = { operationId, bytes: new Uint8Array([71, 72, 73]) };
    await store.appendOperation(sessionId, documentId, operation);
    const restored = await store.load(sessionId, documentId);
    assert.equal(restored.length, 1);
    assert.equal(restored[0].operationId, operationId);
    assert.deepEqual([...restored[0].bytes], [71, 72, 73]);
  });
});

test("repeating an ACK remains idempotent after the operation leaves the pending set", async () => {
  await withStore(async (store) => {
    const sessionId = randomUUID();
    const documentId = "src/repeated-ack-after-removal.js";
    const operation = { operationId: randomUUID(), bytes: new Uint8Array([74]) };

    await store.appendOperation(sessionId, documentId, operation);
    await store.acknowledgeOperation(sessionId, documentId, operation.operationId);
    await store.acknowledgeOperation(sessionId, documentId, operation.operationId);

    assert.deepEqual(await store.load(sessionId, documentId), []);
  });
});


test("recovery export waits for the per-document writer barrier", async () => {
  await withStore(async (store) => {
    const sessionId = randomUUID();
    const documentId = "src/export-read-barrier.js";
    const operation = { operationId: randomUUID(), bytes: new Uint8Array([81, 82]) };
    await store.appendOperation(sessionId, documentId, operation);

    let entered;
    let release;
    const enteredLock = new Promise((resolve) => { entered = resolve; });
    const holdLock = new Promise((resolve) => { release = resolve; });
    const blocker = store.withJournalLock(sessionId, documentId, async () => {
      entered();
      await holdLock;
    });
    await enteredLock;

    let settled = false;
    const exporting = store.exportAll().then((archive) => {
      settled = true;
      return archive;
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(settled, false, "export must wait while a document writer owns the lock");

    release();
    await blocker;
    const archive = await exporting;
    const journal = archive.journals.find((item) => item.sessionId === sessionId && item.documentId === documentId);
    assert.equal(journal.operations.length, 1);
    assert.equal(journal.operations[0].operationId, operation.operationId);
  });
});

test("recovery count waits for the per-document writer barrier and excludes durable ACKs", async () => {
  await withStore(async (store) => {
    const sessionId = randomUUID();
    const documentId = "src/count-read-barrier.js";
    const operation = { operationId: randomUUID(), bytes: new Uint8Array([91]) };
    await store.appendOperation(sessionId, documentId, operation);

    let entered;
    let release;
    const enteredLock = new Promise((resolve) => { entered = resolve; });
    const holdLock = new Promise((resolve) => { release = resolve; });
    const blocker = store.withJournalLock(sessionId, documentId, async () => {
      entered();
      await holdLock;
    });
    await enteredLock;

    let settled = false;
    const counting = store.countOperations(sessionId).then((count) => {
      settled = true;
      return count;
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(settled, false, "count must wait while a document writer owns the lock");

    release();
    await blocker;
    assert.equal(await counting, 1);
    await store.acknowledgeOperation(sessionId, documentId, operation.operationId);
    assert.equal(await store.countOperations(sessionId), 0);
    assert.deepEqual((await store.exportAll()).journals, []);
  });
});
