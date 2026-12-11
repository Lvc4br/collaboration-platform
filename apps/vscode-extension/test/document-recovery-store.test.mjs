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
