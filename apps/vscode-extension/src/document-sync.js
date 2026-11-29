const Y = require("yjs");
const { createHash } = require("node:crypto");

const LOCAL_ORIGIN = Symbol("collaboration-local");
const REMOTE_ORIGIN = Symbol("collaboration-remote");
const MAX_PENDING_BYTES = 16 * 1024 * 1024;
const normalizeText = (value) => value.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
const EXCLUDED_DIRECTORIES = new Set([".git", "node_modules", ".venv", "venv", "dist", "build", "coverage", ".ssh", ".aws", ".gnupg"]);
const SENSITIVE_FILE = /^(?:\.env(?:\..*)?|\.npmrc|\.pypirc|\.netrc|id_rsa|id_ed25519|id_ecdsa|id_dsa|authorized_keys|known_hosts|credentials(?:\.json)?|service-account\.json)$/i;
const SENSITIVE_EXTENSION = /\.(?:pem|key|p12|pfx|kdbx|jks)$/i;

function isExcludedPath(relativePath) {
  const lower = relativePath.toLowerCase();
  const segments = lower.split("/");
  if (segments.some((segment) => EXCLUDED_DIRECTORIES.has(segment))) return true;
  if (segments.some((segment) => segment === "secrets" || segment === "secret" || segment === "credentials")) return true;
  const filename = segments.at(-1) ?? "";
  return SENSITIVE_FILE.test(filename) || SENSITIVE_EXTENSION.test(filename) || lower.startsWith(".config/gcloud/");
}

function documentIdentity(vscode, document) {
  if (!document?.uri || document.uri.scheme !== "file") return null;
  const folder = vscode.workspace.getWorkspaceFolder(document.uri);
  if (!folder) return null;
  let relativePath = vscode.workspace.asRelativePath(document.uri, false).replace(/\\/g, "/");
  if (!relativePath || relativePath.startsWith("../") || relativePath === ".." || relativePath.startsWith("/")) {
    return null;
  }
  if ((vscode.workspace.workspaceFolders ?? []).length > 1) {
    relativePath = `${folder.name}/${relativePath}`;
  }
  if (relativePath.length > 2048 || isExcludedPath(relativePath)) return null;
  const documentId = createHash("sha256").update(relativePath).digest("hex").slice(0, 32);
  return { documentId, path: relativePath };
}

class DocumentSyncManager {
  constructor({ vscode, session, sendMessage, sendDocumentUpdate, output }) {
    this.vscode = vscode;
    this.session = session;
    this.sendMessage = sendMessage;
    this.sendDocumentUpdate = sendDocumentUpdate;
    this.output = output;
    this.entries = new Map();
    this.byUri = new Map();
    this.disposables = [];
    this.remoteAwareness = new Map();
    this.awarenessDecorations = new Map();
    this.pendingAwareness = new Map();
    this.awarenessTimer = null;
    this.started = false;
  }

  start() {
    if (this.started) return;
    this.started = true;
    this.disposables.push(
      this.vscode.workspace.onDidOpenTextDocument((document) => this.openDocument(document)),
      this.vscode.workspace.onDidCloseTextDocument((document) => this.closeDocument(document)),
      this.vscode.workspace.onDidChangeTextDocument((event) => this.handleLocalChange(event))
    );
    if (this.vscode.window?.onDidChangeTextEditorSelection) {
      this.disposables.push(this.vscode.window.onDidChangeTextEditorSelection((event) => this.handleSelectionChange(event)));
    }
    if (this.vscode.window?.onDidChangeActiveTextEditor) {
      this.disposables.push(this.vscode.window.onDidChangeActiveTextEditor(() => {
        for (const entry of this.entries.values()) this.applyAwarenessDecorations(entry);
      }));
    }
    for (const document of this.vscode.workspace.textDocuments ?? []) this.openDocument(document, true);
  }

  openAll() {
    for (const entry of this.entries.values()) {
      entry.synced = false;
      entry.initialSyncing = true;
      entry.openSent = this.sendMessage("document.open", {
        documentId: entry.documentId,
        path: entry.path
      }) === true;
    }
  }

  openDocument(document, deferSend = false) {
    const identity = documentIdentity(this.vscode, document);
    if (!identity) return null;
    const uriKey = document.uri.toString();
    const existing = this.byUri.get(uriKey);
    if (existing) {
      existing.document = document;
      return existing;
    }
    const duplicateIdentity = this.entries.get(identity.documentId);
    if (duplicateIdentity && duplicateIdentity.uriKey !== uriKey) {
      this.output?.appendLine("Skipped " + identity.path + ": document identifier collides with another open workspace file.");
      return null;
    }

    const ydoc = new Y.Doc({ guid: identity.documentId });
    const text = ydoc.getText("content");
    const entry = {
      ...identity,
      uriKey,
      document,
      ydoc,
      text,
      synced: false,
      initialized: false,
      initialSyncing: true,
      openSent: false,
      applyingRemote: false,
      pendingUpdates: [],
      pendingBytes: 0,
      clientSequence: 0,
      serverStateVector: null,
      flushing: false,
      applyQueue: Promise.resolve()
    };

    ydoc.on("update", (update, origin) => {
      if (origin !== LOCAL_ORIGIN) return;
      this.queueLocalUpdate(entry, update);
    });
    text.observe((event) => {
      if (event.transaction.origin === REMOTE_ORIGIN && entry.initialized && !entry.initialSyncing) {
        this.queueApplyText(entry);
      }
    });

    this.entries.set(entry.documentId, entry);
    this.byUri.set(uriKey, entry);
    if (this.sendMessage("document.open", { documentId: entry.documentId, path: entry.path }) === true) {
      entry.openSent = true;
    }
    return entry;
  }

  closeDocument(document) {
    const entry = this.byUri.get(document.uri.toString());
    if (!entry) return;
    if (entry.openSent) {
      this.sendMessage("document.awareness", { documentId: entry.documentId, state: { active: false } });
      this.sendMessage("document.close", { documentId: entry.documentId });
    }
    this.remoteAwareness.delete(entry.documentId);
    this.applyAwarenessDecorations(entry);
    this.byUri.delete(entry.uriKey);
    this.entries.delete(entry.documentId);
    entry.ydoc.destroy();
  }

  handleLocalChange(event) {
    const entry = this.byUri.get(event.document.uri.toString());
    if (!entry || entry.applyingRemote) return;
    if (this.session.role === "viewer") {
      this.queueApplyText(entry);
      return;
    }
    const nextText = normalizeText(event.document.getText());
    const currentText = entry.text.toString();
    if (nextText === currentText) return;
    entry.ydoc.transact(() => {
      if (entry.text.length > 0) entry.text.delete(0, entry.text.length);
      if (nextText.length > 0) entry.text.insert(0, nextText);
    }, LOCAL_ORIGIN);
  }

  queueLocalUpdate(entry, update) {
    const bytes = new Uint8Array(update);
    if (entry.pendingBytes + bytes.byteLength > MAX_PENDING_BYTES) {
      const consolidated = Y.encodeStateAsUpdate(entry.ydoc);
      if (consolidated.byteLength > MAX_PENDING_BYTES) {
        this.output?.appendLine(`Local pending state for ${entry.path} exceeds 16 MiB; waiting for reconnection is unsafe.`);
        return;
      }
      entry.pendingUpdates = [consolidated];
      entry.pendingBytes = consolidated.byteLength;
    } else {
      entry.pendingUpdates.push(bytes);
      entry.pendingBytes += bytes.byteLength;
    }
    void this.flushPending(entry);
  }

  async flushPending(entry) {
    if (entry.flushing) return entry.flushPromise;
    if (!entry.synced || this.session.role === "viewer") return;
    entry.flushing = true;
    entry.flushPromise = (async () => {
      while (entry.pendingUpdates.length > 0 && entry.synced) {
        const update = entry.pendingUpdates[0];
        const nextSequence = entry.clientSequence + 1;
        const sent = await this.sendDocumentUpdate(entry.documentId, update, nextSequence);
        if (!sent) break;
        entry.pendingUpdates.shift();
        entry.pendingBytes -= update.byteLength;
        entry.clientSequence = nextSequence;
      }
    })();
    try {
      await entry.flushPromise;
    } catch (error) {
      this.output?.appendLine(`Could not synchronize ${entry.path}: ${error.message}`);
    } finally {
      entry.flushing = false;
      entry.flushPromise = null;
    }
  }

  async handleMessage(message) {
    const payload = message.payload ?? {};
    if (message.type === "protocol.error") {
      this.output?.appendLine("Server protocol error: " + payload.code + " — " + payload.message);
      return;
    }
    const entry = this.entries.get(payload.documentId);
    if (!entry) return;
    if (message.type === "document.sync.response") {
      entry.initialSyncing = true;
      entry.serverStateVector = Buffer.from(payload.stateVectorBase64, "base64");
      Y.applyUpdate(entry.ydoc, Buffer.from(payload.updateBase64, "base64"), REMOTE_ORIGIN);
      await this.finishSync(entry);
    } else if (message.type === "document.update") {
      Y.applyUpdate(entry.ydoc, Buffer.from(payload.updateBase64, "base64"), REMOTE_ORIGIN);
    } else if (message.type === "document.awareness") {
      this.handleAwareness(entry, message);
    } else if (message.type === "protocol.error") {
      this.output?.appendLine(`Server rejected document operation for ${entry.path}: ${payload.code} — ${payload.message}`);
    }
  }

  handleSelectionChange(event) {
    const entry = this.byUri.get(event.textEditor?.document?.uri?.toString());
    if (!entry || !entry.openSent) return;
    const selection = event.selections?.[0];
    if (!selection?.active) return;
    const state = { active: true, cursor: { line: selection.active.line, character: selection.active.character } };
    if (!selection.isEmpty && selection.anchor) {
      state.selection = { anchorLine: selection.anchor.line, anchorCharacter: selection.anchor.character, activeLine: selection.active.line, activeCharacter: selection.active.character };
    }
    this.pendingAwareness.set(entry.documentId, { entry, state });
    if (this.awarenessTimer) clearTimeout(this.awarenessTimer);
    this.awarenessTimer = setTimeout(() => {
      this.awarenessTimer = null;
      const pending = [...this.pendingAwareness.values()];
      this.pendingAwareness.clear();
      for (const item of pending) this.sendMessage("document.awareness", { documentId: item.entry.documentId, state: item.state });
    }, 50);
  }

  sendAwarenessForEntry(entry) {
    const editor = this.vscode.window?.visibleTextEditors?.find((item) => item.document.uri.toString() === entry.uriKey);
    const selection = editor?.selections?.[0];
    if (!selection?.active || !entry.openSent) return;
    const state = { active: true, cursor: { line: selection.active.line, character: selection.active.character } };
    if (!selection.isEmpty && selection.anchor) state.selection = { anchorLine: selection.anchor.line, anchorCharacter: selection.anchor.character, activeLine: selection.active.line, activeCharacter: selection.active.character };
    this.sendMessage("document.awareness", { documentId: entry.documentId, state });
  }

  handleAwareness(entry, message) {
    if (message.senderId === this.session.participantId) return;
    let states = this.remoteAwareness.get(entry.documentId);
    if (!states) this.remoteAwareness.set(entry.documentId, states = new Map());
    if (message.payload.state?.active === false) states.delete(message.senderId);
    else states.set(message.senderId, { state: message.payload.state, displayName: message.payload.displayName ?? message.senderId.slice(0, 8) });
    if (states.size === 0) this.remoteAwareness.delete(entry.documentId);
    this.applyAwarenessDecorations(entry);
  }

  getAwarenessDecorations(participantId) {
    let decorations = this.awarenessDecorations.get(participantId);
    if (decorations) return decorations;
    if (!this.vscode.window?.createTextEditorDecorationType || !this.vscode.ThemeColor) return null;
    const palette = ["editorOverviewRuler.infoForeground", "editorOverviewRuler.warningForeground", "editorOverviewRuler.addedForeground", "editorOverviewRuler.modifiedForeground"];
    const hash = createHash("sha256").update(participantId).digest();
    const color = new this.vscode.ThemeColor(palette[hash[0] % palette.length]);
    decorations = {
      cursor: this.vscode.window.createTextEditorDecorationType({ before: { contentText: "▏", color, margin: "0 0 0 0" }, overviewRulerColor: color, overviewRulerLane: this.vscode.OverviewRulerLane?.Right }),
      selection: this.vscode.window.createTextEditorDecorationType({ backgroundColor: new this.vscode.ThemeColor("editor.selectionBackground"), borderColor: color, borderWidth: "1px", borderStyle: "solid", overviewRulerColor: color, overviewRulerLane: this.vscode.OverviewRulerLane?.Right })
    };
    this.awarenessDecorations.set(participantId, decorations);
    return decorations;
  }

  applyAwarenessDecorations(entry) {
    const editors = (this.vscode.window?.visibleTextEditors ?? []).filter((editor) => editor.document.uri.toString() === entry.uriKey);
    if (editors.length === 0) return;
    for (const editor of editors) for (const decorations of this.awarenessDecorations.values()) { editor.setDecorations(decorations.cursor, []); editor.setDecorations(decorations.selection, []); }
    const states = this.remoteAwareness.get(entry.documentId);
    if (!states) return;
    for (const [participantId, awareness] of states) {
      const decorations = this.getAwarenessDecorations(participantId);
      if (!decorations) continue;
      for (const editor of editors) {
        const document = editor.document;
        const cursorOptions = [];
        const selectionOptions = [];
        const cursor = awareness.state.cursor;
        if (cursor && Number.isInteger(cursor.line) && Number.isInteger(cursor.character)) {
          const line = Math.min(Math.max(cursor.line, 0), Math.max(0, document.lineCount - 1));
          const maxCharacter = document.lineAt ? document.lineAt(line).text.length : cursor.character;
          const character = Math.min(Math.max(cursor.character, 0), maxCharacter);
          cursorOptions.push({ range: new this.vscode.Range(line, character, line, character), hoverMessage: awareness.displayName + " · cursor" });
        }
        const selection = awareness.state.selection;
        if (selection && ["anchorLine", "anchorCharacter", "activeLine", "activeCharacter"].every((key) => Number.isInteger(selection[key]) && selection[key] >= 0)) {
          const anchorLine = Math.min(selection.anchorLine, Math.max(0, document.lineCount - 1));
          const activeLine = Math.min(selection.activeLine, Math.max(0, document.lineCount - 1));
          const anchorCharacter = Math.min(selection.anchorCharacter, document.lineAt ? document.lineAt(anchorLine).text.length : selection.anchorCharacter);
          const activeCharacter = Math.min(selection.activeCharacter, document.lineAt ? document.lineAt(activeLine).text.length : selection.activeCharacter);
          if (anchorLine !== activeLine || anchorCharacter !== activeCharacter) selectionOptions.push({ range: new this.vscode.Range(anchorLine, anchorCharacter, activeLine, activeCharacter), hoverMessage: awareness.displayName + " · selection" });
        }
        editor.setDecorations(decorations.cursor, cursorOptions);
        editor.setDecorations(decorations.selection, selectionOptions);
      }
    }
  }
  async handleTransfer(transfer) {
    const entry = this.entries.get(transfer.documentId);
    if (!entry) return;
    const isSync = Boolean(transfer.syncStateVectorBase64);
    if (isSync) {
      entry.initialSyncing = true;
      entry.serverStateVector = Buffer.from(transfer.syncStateVectorBase64, "base64");
    }
    Y.applyUpdate(entry.ydoc, transfer.bytes, REMOTE_ORIGIN);
    if (isSync) await this.finishSync(entry);
  }

  async finishSync(entry) {
    entry.initialSyncing = false;
    entry.synced = false;
    if (!entry.initialized) {
      entry.initialized = true;
      const localText = normalizeText(entry.document.getText());
      if (this.session.role !== "viewer" && entry.text.length === 0 &&
          localText.length > 0 && entry.pendingUpdates.length === 0) {
        entry.ydoc.transact(() => entry.text.insert(0, localText), LOCAL_ORIGIN);
      } else {
        await this.queueApplyText(entry);
      }
    } else {
      await this.queueApplyText(entry);
    }

    if (this.session.role !== "viewer" && entry.serverStateVector) {
      const missingFromServer = Y.encodeStateAsUpdate(entry.ydoc, entry.serverStateVector);
      if (missingFromServer.byteLength > MAX_PENDING_BYTES) {
        this.output?.appendLine("Unsynchronized Yjs state for " + entry.path + " exceeds the 16 MiB transfer limit.");
      }
      if (missingFromServer.byteLength > 2) {
        entry.pendingUpdates = [missingFromServer];
        entry.pendingBytes = missingFromServer.byteLength;
      } else {
        entry.pendingUpdates = [];
        entry.pendingBytes = 0;
      }
    }
    entry.synced = true;
    this.sendAwarenessForEntry(entry);
    await this.flushPending(entry);
  }

  queueApplyText(entry) {
    if (entry.initialSyncing) return entry.applyQueue;
    entry.applyQueue = entry.applyQueue
      .then(() => this.applyTextToEditor(entry))
      .catch((error) => this.output?.appendLine(`Could not apply remote text to ${entry.path}: ${error.message}`));
    return entry.applyQueue;
  }

  async applyTextToEditor(entry) {
    if (entry.applyingRemote) return;
    const currentText = entry.document.getText();
    const sharedText = entry.text.toString();
    if (normalizeText(currentText) === sharedText) return;
    const editorText = entry.document.eol === this.vscode.EndOfLine.CRLF
      ? sharedText.replace(/\n/g, "\r\n") : sharedText;
    entry.applyingRemote = true;
    try {
      const edit = new this.vscode.WorkspaceEdit();
      edit.replace(
        entry.document.uri,
        new this.vscode.Range(entry.document.positionAt(0), entry.document.positionAt(currentText.length)),
        editorText
      );
      const applied = await this.vscode.workspace.applyEdit(edit);
      if (!applied) this.output?.appendLine(`VS Code rejected a remote edit for ${entry.path}.`);
    } finally {
      entry.applyingRemote = false;
    }
  }

  stop() {
    if (this.awarenessTimer) clearTimeout(this.awarenessTimer);
    this.awarenessTimer = null;
    this.pendingAwareness.clear();
    for (const entry of this.entries.values()) {
      if (entry.openSent) {
        this.sendMessage("document.awareness", { documentId: entry.documentId, state: { active: false } });
        this.sendMessage("document.close", { documentId: entry.documentId });
      }
      entry.ydoc.destroy();
    }
    this.entries.clear();
    this.byUri.clear();
    this.remoteAwareness.clear();
    for (const decorations of this.awarenessDecorations.values()) {
      decorations.cursor.dispose();
      decorations.selection.dispose();
    }
    this.awarenessDecorations.clear();
    for (const disposable of this.disposables.splice(0)) disposable.dispose();
    this.started = false;
  }
}

module.exports = { DocumentSyncManager };
