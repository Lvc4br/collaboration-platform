import * as Y from "yjs";

export const MAX_DOCUMENT_UPDATE_BYTES = 64 * 1024;
export const MAX_DOCUMENT_SNAPSHOT_BYTES = 16 * 1024 * 1024;
export const MAX_STATE_VECTOR_BYTES = 64 * 1024;
const MAX_DOCUMENT_GUID_LENGTH = 128;

export function createSharedDocument({ guid } = {}) {
  if (guid !== undefined && (
    typeof guid !== "string" ||
    guid.length === 0 ||
    guid.length > MAX_DOCUMENT_GUID_LENGTH
  )) {
    throw new TypeError("Document guid must be a non-empty string of at most 128 characters.");
  }

  const doc = new Y.Doc(guid === undefined ? undefined : { guid });

  return {
    doc,
    getText(name = "content") {
      if (typeof name !== "string" || !/^[a-zA-Z0-9._-]{1,64}$/.test(name)) {
        throw new TypeError("Document text name must be a short safe identifier.");
      }
      return doc.getText(name);
    },
    encodeState() {
      return Y.encodeStateAsUpdate(doc);
    },
    encodeStateVector() {
      return Y.encodeStateVector(doc);
    },
    applySnapshot(snapshot) {
      if (!(snapshot instanceof Uint8Array) || snapshot.byteLength < 1 ||
          snapshot.byteLength > MAX_DOCUMENT_SNAPSHOT_BYTES) {
        throw new RangeError("Document snapshot must contain between 1 byte and 16 MiB.");
      }
      Y.applyUpdate(doc, snapshot);
    },
    encodeUpdateSince(stateVector) {
      if (!(stateVector instanceof Uint8Array)) {
        throw new TypeError("A binary Yjs state vector is required.");
      }
      if (stateVector.byteLength > MAX_STATE_VECTOR_BYTES) {
        throw new RangeError("State vector exceeds the configured size limit.");
      }
      return Y.encodeStateAsUpdate(doc, stateVector);
    },
    applyUpdate(update, origin = null) {
      if (!(update instanceof Uint8Array)) {
        throw new TypeError("A binary Yjs document update is required.");
      }
      if (update.byteLength > MAX_DOCUMENT_UPDATE_BYTES) {
        throw new RangeError("Document update exceeds the configured size limit.");
      }
      Y.applyUpdate(doc, update, origin);
    },
    applyTransferUpdate(update, origin = null) {
      if (!(update instanceof Uint8Array) || update.byteLength < 1 ||
          update.byteLength > MAX_DOCUMENT_SNAPSHOT_BYTES) {
        throw new RangeError("Transferred document update must contain between 1 byte and 16 MiB.");
      }
      Y.applyUpdate(doc, update, origin);
    },
    destroy() {
      doc.destroy();
    }
  };
}
