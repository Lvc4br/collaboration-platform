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


test("recovery export has an aggregate memory safety bound", async () => {
  const source = await fs.readFile(new URL("../src/document-recovery-store.js", import.meta.url), "utf8");
  assert.match(source, /MAX_EXPORT_BYTES = 64 \* 1024 \* 1024/);
  assert.match(source, /totalExportBytes > MAX_EXPORT_BYTES/);
});
