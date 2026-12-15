import test from "node:test";
import assert from "node:assert/strict";
import {
  createSharedDocument,
  MAX_DOCUMENT_UPDATE_BYTES,
  MAX_STATE_VECTOR_BYTES
} from "../packages/documents/src/index.js";

test("concurrent edits converge after exchanging Yjs updates", () => {
  const alice = createSharedDocument();
  const bob = createSharedDocument();
  try {
    const aliceText = alice.getText();
    const bobText = bob.getText();
    aliceText.insert(0, "Hello");
    bobText.insert(0, "World");

    const aliceUpdate = alice.encodeState();
    const bobUpdate = bob.encodeState();
    alice.applyUpdate(bobUpdate);
    bob.applyUpdate(aliceUpdate);

    assert.equal(aliceText.toString(), bobText.toString());
    assert.ok(aliceText.toString().includes("Hello"));
    assert.ok(aliceText.toString().includes("World"));
  } finally {
    alice.destroy();
    bob.destroy();
  }
});

test("state-vector diff sends only missing document state", () => {
  const source = createSharedDocument();
  const replica = createSharedDocument();
  try {
    source.getText().insert(0, "initial");
    replica.applyUpdate(source.encodeState());
    source.getText().insert(7, " update");
    const diff = source.encodeUpdateSince(replica.encodeStateVector());
    replica.applyUpdate(diff);
    assert.equal(replica.getText().toString(), "initial update");
  } finally {
    source.destroy();
    replica.destroy();
  }
});

test("document update API rejects invalid and oversized payloads", () => {
  const document = createSharedDocument();
  try {
    assert.throws(() => document.applyUpdate("not-binary"), /binary Yjs document update/);
    assert.throws(
      () => document.applyUpdate(new Uint8Array(MAX_DOCUMENT_UPDATE_BYTES + 1)),
      /size limit/
    );
    assert.throws(
      () => document.encodeUpdateSince(new Uint8Array(MAX_STATE_VECTOR_BYTES + 1)),
      /state vector.*size limit/i
    );
    assert.throws(() => document.getText("../secrets"), /safe identifier/);
  } finally {
    document.destroy();
  }
});

test("document GUID is validated before creating a shared document", () => {
  assert.throws(() => createSharedDocument({ guid: "" }), /guid must be a non-empty string/i);
  assert.throws(() => createSharedDocument({ guid: "x".repeat(129) }), /at most 128/i);
  assert.throws(() => createSharedDocument({ guid: 42 }), /guid must be a non-empty string/i);
});
