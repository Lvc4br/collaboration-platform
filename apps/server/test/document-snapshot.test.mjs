import test from "node:test";
import assert from "node:assert/strict";
import { createSharedDocument } from "../../../packages/documents/src/index.js";

test("Yjs snapshot restores the complete state and accepts later incremental updates", () => {
  const original = createSharedDocument({ guid: "snapshot-test" });
  const restored = createSharedDocument({ guid: "snapshot-test" });
  const later = createSharedDocument({ guid: "snapshot-test" });

  try {
    original.getText("content").insert(0, "snapshot ");
    original.getText("content").insert(9, "state");
    const snapshot = original.encodeState();
    restored.applySnapshot(snapshot);
    assert.equal(restored.getText("content").toString(), "snapshot state");

    later.applySnapshot(snapshot);
    later.getText("content").insert(14, " plus");
    const incremental = later.encodeUpdateSince(original.encodeStateVector());
    restored.applyUpdate(incremental);
    assert.equal(restored.getText("content").toString(), "snapshot state plus");
  } finally {
    original.destroy();
    restored.destroy();
    later.destroy();
  }
});

test("Yjs snapshot restore rejects empty and oversized payloads", () => {
  const document = createSharedDocument();
  try {
    assert.throws(() => document.applySnapshot(new Uint8Array()), /between 1 byte and 16 MiB/);
    assert.throws(() => document.applySnapshot(new Uint8Array(16 * 1024 * 1024 + 1)), /between 1 byte and 16 MiB/);
  } finally {
    document.destroy();
  }
});
