const { createHash, randomUUID } = require("node:crypto");
const { createHash: sha256 } = require("node:crypto");
const Y = require("yjs");

const MAX_UPDATE_BYTES = 64 * 1024;
const MAX_TRANSFER_BYTES = 16 * 1024 * 1024;
const CHUNK_BYTES = 48 * 1024;
const LOCAL_ORIGIN = Symbol("local-editor-change");

class DocumentSyncController {
  constructor({ vscode, send, sessionId, participantId, role, onError = () => {} }) {
    this.vscode = vscode;
    this.send = send;
    this.sessionId = sessionId;
    this.participantId = participantId;
    this.role = role;
    this.onError = onError;
    this.documents = new Map();
    this.connected = false;
    this.sequence = 0;
  }

  documentId(document) {
    return `doc-${createHash("sha256").update(document.uri.toString()).digest("hex").slice(0, 32)}`;
  }

  open(document) {
    if (!document || document.isClosed || document.uri.scheme === "output") return;
    const documentId = this.documentId(document);
    if (this.documents.has(documentId)) return;
    const ydoc = new Y.Doc({ guid: documentId });
    const text = ydoc.getText("content");
    const entry = { documentId, document, ydoc, text, opened: false, synced: false, pendingLocalText: null };
    ydoc.on("update", (update, origin) => {
      if (origin === LOCAL_ORIGIN && entry.synced && this.role !== "viewer") this.sendUpdate(entry, update).catch(this.onError);
    });
    this.documents.set(documentId, entry);
    if (this.connected) this.openOnServer(entry);
  }

  openOnServer(entry) {
    if (entry.opened || !this.connected) return;
    entry.opened = true;
    void this.send("document.open", { documentId: entry.documentId }).then((sent) => {
      if (!sent) entry.opened = false;
    });
  }

  setConnected(connected) {
    this.connected = Boolean(connected);
    if (!this.connected) {
      for (const entry of this.documents.values()) { entry.opened = false; entry.synced = false; }
      return;
    }
    for (const entry of this.documents.values()) this.openOnServer(entry);
  }

  async handleMessage(message) {
    const entry = this.documents.get(message?.payload?.documentId);
    if (!entry) return false;
    try {
      if (message.type === "document.sync.response") {
        Y.applyUpdate(entry.ydoc, Buffer.from(message.payload.updateBase64, "base64"));
        entry.synced = true;
        if (entry.pendingLocalText !== null && this.role !== "viewer") {
          const pending = entry.pendingLocalText;
          entry.pendingLocalText = null;
          this.replaceSharedText(entry, pending);
        } else if (entry.text.length === 0 && entry.document.getText().length > 0 && this.role !== "viewer") {
          this.replaceSharedText(entry, entry.document.getText());
        } else {
          await this.applyRemoteText(entry);
        }
        return true;
      }
      if (message.type === "document.update") {
        Y.applyUpdate(entry.ydoc, Buffer.from(message.payload.updateBase64, "base64"));
        await this.applyRemoteText(entry);
        return true;
      }
      return false;
    } catch (error) {
      this.onError(error);
      return false;
    }
  }

  async handleTransfer(documentId, bytes) {
    const entry = this.documents.get(documentId);
    if (!entry) return false;
    try {
      Y.applyUpdate(entry.ydoc, bytes);
      await this.applyRemoteText(entry);
      return true;
    } catch (error) {
      this.onError(error);
      return false;
    }
  }

  async applyRemoteText(entry) {
    const nextText = entry.text.toString();
    if (entry.document.isClosed || entry.document.getText() === nextText) return;
    const fullRange = new this.vscode.Range(
      entry.document.positionAt(0),
      entry.document.positionAt(entry.document.getText().length)
    );
    const edit = new this.vscode.WorkspaceEdit();
    edit.replace(entry.document.uri, fullRange, nextText);
    const applied = await this.vscode.workspace.applyEdit(edit);
    if (!applied) this.onError(new Error("VS Code rejected a remote document edit."));
  }

  replaceSharedText(entry, value) {
    if (entry.text.length === value.length && entry.text.toString() === value) return;
    entry.ydoc.transact(() => {
      if (entry.text.length) entry.text.delete(0, entry.text.length);
      if (value) entry.text.insert(0, value);
    }, LOCAL_ORIGIN);
  }

  onDocumentChanged(event) {
    const entry = this.documents.get(this.documentId(event.document));
    if (!entry || this.role === "viewer" || event.document.isClosed) return;
    const current = event.document.getText();
    if (!entry.synced) {
      entry.pendingLocalText = current;
      return;
    }
    if (current !== entry.text.toString()) this.replaceSharedText(entry, current);
  }

  async sendUpdate(entry, update) {
    if (update.byteLength < 1 || update.byteLength > MAX_TRANSFER_BYTES) {
      this.onError(new RangeError("Editor update exceeds the 16 MiB transfer limit."));
      return;
    }
    const clientSequence = ++this.sequence;
    if (update.byteLength <= MAX_UPDATE_BYTES) {
      await this.send("document.update", {
        documentId: entry.documentId,
        updateBase64: Buffer.from(update).toString("base64"),
        clientSequence
      });
      return;
    }
    const transferId = randomUUID();
    const bytes = Buffer.from(update);
    const totalChunks = Math.ceil(bytes.byteLength / CHUNK_BYTES);
    const started = await this.send("document.transfer.start", {
      documentId: entry.documentId, transferId, totalBytes: bytes.byteLength,
      chunkSize: CHUNK_BYTES, sha256: sha256("sha256").update(bytes).digest("hex")
    });
    if (!started) return;
    for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex += 1) {
      const offset = chunkIndex * CHUNK_BYTES;
      const sent = await this.send("document.transfer.chunk", {
        documentId: entry.documentId, transferId, chunkIndex,
        dataBase64: bytes.subarray(offset, Math.min(offset + CHUNK_BYTES, bytes.byteLength)).toString("base64")
      });
      if (!sent) return;
    }
    await this.send("document.transfer.complete", { documentId: entry.documentId, transferId });
  }

  close(document) {
    const documentId = this.documentId(document);
    const entry = this.documents.get(documentId);
    if (!entry) return;
    if (this.connected && entry.opened) this.send("document.close", { documentId });
    entry.ydoc.destroy();
    this.documents.delete(documentId);
  }

  dispose() {
    this.connected = false;
    for (const entry of this.documents.values()) entry.ydoc.destroy();
    this.documents.clear();
  }
}

module.exports = { DocumentSyncController };
