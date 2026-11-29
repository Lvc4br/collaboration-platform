import * as Y from "yjs";

export const MAX_DOCUMENT_UPDATE_BYTES = 64 * 1024;

export function createSharedDocument({ guid } = {}) {
  const doc = new Y.Doc(guid ? { guid } : undefined);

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
    encodeUpdateSince(stateVector) {
      if (!(stateVector instanceof Uint8Array)) {
        throw new TypeError("A binary Yjs state vector is required.");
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
    destroy() {
      doc.destroy();
    }
  };
}
