const Y = require("yjs");
const { createHash, randomUUID } = require("node:crypto");
const { realpathSync, statSync } = require("node:fs");
const path = require("node:path");

const LOCAL_ORIGIN = Symbol("collaboration-local");
const REMOTE_ORIGIN = Symbol("collaboration-remote");
const RECOVERY_ORIGIN = Symbol("collaboration-recovery");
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

function canonicalWorkspaceRelativePath(folder, documentUri) {
  const workspacePath = folder.uri?.fsPath;
  const documentPath = documentUri.fsPath;
  if (typeof workspacePath !== "string" || typeof documentPath !== "string") return null;

  let canonicalWorkspace;
  try {
    canonicalWorkspace = realpathSync.native(workspacePath);
  } catch (error) {
    // Lightweight test hosts and not-yet-created workspace roots can fall
    // back to VS Code's relative-path resolver. A real workspace root exists.
    return error.code === "ENOENT" ? undefined : null;
  }

  let canonicalDocument;
  let documentExists = true;
  try {
    canonicalDocument = realpathSync.native(documentPath);
  } catch (error) {
    if (error.code !== "ENOENT") return null;
    documentExists = false;
    let canonicalParent;
    try {
      canonicalParent = realpathSync.native(path.dirname(documentPath));
    } catch (parentError) {
      return parentError.code === "ENOENT" ? undefined : null;
    }
    canonicalDocument = path.join(canonicalParent, path.basename(documentPath));
  }

  const relativePath = path.relative(canonicalWorkspace, canonicalDocument);
  if (!relativePath || relativePath === ".." ||
      relativePath.startsWith(".." + path.sep) || path.isAbsolute(relativePath)) {
    return null;
  }
  if (documentExists) {
    try {
      const stat = statSync(canonicalDocument);
      if (!stat.isFile() || stat.nlink !== 1) return null;
    } catch {
      return null;
    }
  }
  return relativePath.split(path.sep).join("/");
}

function documentIdentity(vscode, document) {
  if (!document?.uri || document.uri.scheme !== "file") return null;
  const folder = vscode.workspace.getWorkspaceFolder(document.uri);
  if (!folder) return null;
  const canonicalPath = canonicalWorkspaceRelativePath(folder, document.uri);
  if (canonicalPath === null) return null;
  let relativePath = (canonicalPath ?? vscode.workspace.asRelativePath(document.uri, false)).replace(/\\/g, "/");
  if (!relativePath || relativePath.startsWith("../") || relativePath === ".." || relativePath.startsWith("/")) {
    return null;
  }
  const workspaceFolders = vscode.workspace.workspaceFolders ?? [];
  if (workspaceFolders.length > 1) {
    const folderName = folder.name;
    if (typeof folderName !== "string" || !folderName || folderName === "." ||
        folderName === ".." || folderName.length > 128 || /[\\/]/.test(folderName) ||
        workspaceFolders.some((item) => item !== folder && item.name === folderName)) {
      return null;
    }
    relativePath = `${folderName}/${relativePath}`;
  }
  if (relativePath.length > 2048 || isExcludedPath(relativePath)) return null;
  const documentId = createHash("sha256").update(relativePath).digest("hex").slice(0, 32);
  return { documentId, path: relativePath };
}

class DocumentSyncManager {
  constructor({ vscode, session, sendMessage, sendDocumentUpdate, recoveryStore, output, retryBaseMs = 1000, retryMaxMs = 30_000 }) {
    if (!Number.isSafeInteger(retryBaseMs) || retryBaseMs < 1 || !Number.isSafeInteger(retryMaxMs) || retryMaxMs < retryBaseMs) {
      throw new RangeError("Document retry delays must be positive safe integers with max >= base.");
    }
    this.vscode = vscode;
    this.recoveryStore = recoveryStore ?? null;
    this.session = session;
    this.sendMessage = sendMessage;
    this.sendDocumentUpdate = sendDocumentUpdate;
    this.output = output;
    this.retryBaseMs = retryBaseMs;
    this.retryMaxMs = retryMaxMs;
    this.entries = new Map();
    this.pendingPersistenceEntries = new Set();
    this.pendingFlushEntries = new Set();
    this.byUri = new Map();
    this.participants = new Map();
    this.decorations = new Map();
    this.disposables = [];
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
      this.disposables.push(this.vscode.window.onDidChangeTextEditorSelection((event) => this.handleLocalSelection(event)));
    }
    if (this.vscode.window?.onDidChangeVisibleTextEditors) {
      this.disposables.push(this.vscode.window.onDidChangeVisibleTextEditors(() => this.renderAllAwareness()));
    }
    for (const document of this.vscode.workspace.textDocuments ?? []) this.openDocument(document, true);
  }

  isDocumentShared(documentUri) {
    return typeof documentUri === "string" && this.byUri.has(documentUri);
  }

  openAll() {
    for (const entry of this.entries.values()) {
      this.cancelPendingRetry(entry);
      entry.retryAttempt = 0;
      entry.retryBlocked = false;
      entry.synced = false;
      entry.initialSyncing = true;
      entry.openSent = false;
      if (this.recoveryStore) {
        void entry.recoveryReady.then(() => this.sendOpen(entry)).catch(() => {});
      } else {
        this.sendOpen(entry);
      }
    }
  }

  sendOpen(entry) {
    if (entry.recoveryError || this.entries.get(entry.documentId) !== entry) return false;
    if (entry.openSent) return true;
    entry.openSent = this.sendMessage("document.open", {
      documentId: entry.documentId,
      path: entry.path
    }) === true;
    return entry.openSent;
  }

  persistPending(entry) {
    if (!this.recoveryStore) return Promise.resolve();
    entry.persistenceRevision += 1;
    const revision = entry.persistenceRevision;
    this.pendingPersistenceEntries.add(entry);
    const save = entry.persistenceQueue.then(async () => {
      await entry.recoveryReady;
      const operations = entry.pendingUpdates.map((item) => ({
        operationId: item.operationId,
        bytes: new Uint8Array(item.bytes)
      }));
      if (typeof this.recoveryStore.appendOperation === "function") {
        for (const operation of operations) {
          await this.recoveryStore.appendOperation(this.session.sessionId, entry.documentId, operation);
        }
      } else {
        // Compatibility for injected test stores and older integrations.
        await this.recoveryStore.save(this.session.sessionId, entry.documentId, operations);
      }
      entry.persistenceError = null;
      if (entry.persistenceRevision === revision) this.pendingPersistenceEntries.delete(entry);
    });
    entry.persistenceQueue = save.catch((error) => {
      entry.persistenceError = error;
      this.output?.appendLine(`Could not persist pending edits for ${entry.path}: ${error.message}`);
    });
    return save;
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
      recoveryReady: Promise.resolve(),
      persistenceQueue: Promise.resolve(),
      persistenceRevision: 0,
      persistenceError: null,
      clientSequence: 0,
      serverStateVector: null,
      flushing: false,
      retryAttempt: 0,
      retryTimer: null,
      retryBlocked: false,
      applyQueue: Promise.resolve(),
      remoteAwareness: new Map(),
      awarenessTimer: null,
      pendingAwareness: null
    };

    ydoc.on("update", (update, origin) => {
      if (origin === LOCAL_ORIGIN) this.queueLocalUpdate(entry, update);
      else if (origin === REMOTE_ORIGIN) this.renderAwareness(entry);
    });
    text.observe((event) => {
      if (event.transaction.origin === REMOTE_ORIGIN && entry.initialized && !entry.initialSyncing) {
        this.queueApplyText(entry);
      }
    });

    this.entries.set(entry.documentId, entry);
    this.byUri.set(uriKey, entry);
    if (this.recoveryStore) {
      entry.recoveryReady = this.recoveryStore.load(this.session.sessionId, entry.documentId)
        .then((operations) => {
          const queuedDuringRestore = entry.pendingUpdates;
          const queuedIds = new Set(queuedDuringRestore.map((operation) => operation.operationId));
          for (const operation of operations) {
            Y.applyUpdate(entry.ydoc, operation.bytes, RECOVERY_ORIGIN);
          }
          entry.pendingUpdates = [
            ...operations.filter((operation) => !queuedIds.has(operation.operationId)),
            ...queuedDuringRestore
          ];
          entry.pendingBytes = entry.pendingUpdates.reduce((total, operation) => total + operation.bytes.byteLength, 0);
        })
        .catch((error) => {
          entry.recoveryError = error;
          this.output?.appendLine(`Could not restore pending edits for ${entry.path}: ${error.message}`);
          throw error;
        });
    }
    if (!deferSend) {
      if (this.recoveryStore) {
        void entry.recoveryReady.then(() => this.sendOpen(entry)).catch(() => {});
      } else {
        this.sendOpen(entry);
      }
    }
    return entry;
  }

  closeDocument(document) {
    const entry = this.byUri.get(document.uri.toString());
    if (!entry) return;
    if (entry.openSent) this.sendMessage("document.close", { documentId: entry.documentId });
    if (entry.awarenessTimer) clearTimeout(entry.awarenessTimer);
    this.cancelPendingRetry(entry);
    this.clearEntryDecorations(entry);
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
    // The v2 recovery journal is append-only: replacing this in-memory queue
    // with a consolidated Yjs snapshot is not a compaction protocol. The old
    // immutable operations would still consume the on-disk 16 MiB budget, so
    // the snapshot append could fail while the old queue had already been
    // discarded. Preserve every operation ID instead; persistence/flush will
    // fail closed at the capacity boundary and leave the durable prefix intact.
    entry.pendingUpdates.push({ bytes, operationId: randomUUID() });
    entry.pendingBytes += bytes.byteLength;
    if (entry.pendingBytes > MAX_PENDING_BYTES) {
      entry.retryBlocked = true;
      entry.synced = false;
      this.cancelPendingRetry(entry);
      this.output?.appendLine(
        `Local pending edits for ${entry.path} exceed the 16 MiB recovery limit. Automatic sync is paused; do not close the editor until the recovery journal is exported or space is safely reclaimed.`
      );
    }
    void this.persistPending(entry).catch(() => {});
    void this.flushPending(entry);
  }

  cancelPendingRetry(entry) {
    if (!entry.retryTimer) return;
    clearTimeout(entry.retryTimer);
    entry.retryTimer = null;
  }

  schedulePendingRetry(entry) {
    if (entry.retryTimer || entry.retryBlocked || !entry.synced || this.session.role === "viewer" ||
        entry.pendingUpdates.length === 0 || entry.persistenceError || this.entries.get(entry.documentId) !== entry) return;
    const delay = Math.min(this.retryBaseMs * (2 ** Math.min(entry.retryAttempt, 10)), this.retryMaxMs);
    entry.retryAttempt += 1;
    entry.retryTimer = setTimeout(() => {
      entry.retryTimer = null;
      if (this.entries.get(entry.documentId) === entry) void this.flushPending(entry);
    }, delay);
    entry.retryTimer.unref?.();
  }

  setConnectionAvailable(available) {
    if (available) return;
    for (const entry of this.entries.values()) {
      entry.synced = false;
      entry.openSent = false;
      this.cancelPendingRetry(entry);
    }
  }

  setSession(session) {
    const previousRole = this.session.role;
    this.session = session;
    if (session.role === "viewer") {
      for (const entry of this.entries.values()) this.cancelPendingRetry(entry);
      return;
    }
    if (previousRole === "viewer") {
      for (const entry of this.entries.values()) {
        entry.retryBlocked = false;
        if (entry.synced) void this.flushPending(entry);
      }
    }
  }

  async flushPending(entry) {
    if (entry.flushing) return entry.flushPromise;
    if (!entry.synced || this.session.role === "viewer" || entry.retryBlocked) return;
    this.cancelPendingRetry(entry);
    entry.flushing = true;
    let retryNeeded = false;
    entry.flushPromise = (async () => {
      while (entry.pendingUpdates.length > 0 && entry.synced && !entry.retryBlocked) {
        await entry.persistenceQueue;
        if (entry.persistenceError) break;
        const pending = entry.pendingUpdates[0];
        const nextSequence = entry.clientSequence + 1;
        let sent = false;
        try {
          sent = await this.sendDocumentUpdate(entry.documentId, pending.bytes, nextSequence, pending.operationId);
        } catch (error) {
          this.output?.appendLine(`Could not send pending update for ${entry.path}: ${error.message}`);
        }
        if (!sent) {
          retryNeeded = true;
          break;
        }
        try {
          if (typeof this.recoveryStore?.acknowledgeOperation === "function") {
            await this.recoveryStore.acknowledgeOperation(this.session.sessionId, entry.documentId, pending.operationId);
          }
        } catch (error) {
          // The operation record was durably appended before send. Keep the
          // same operation at the head of the queue and retry it: the server
          // deduplicates by operationId, and a later ACK write can succeed.
          retryNeeded = true;
          this.output?.appendLine(`Could not persist acknowledgement for ${entry.path}: ${error.message}`);
          break;
        }
        entry.pendingUpdates.shift();
        entry.pendingBytes -= pending.bytes.byteLength;
        entry.clientSequence = nextSequence;
        entry.retryAttempt = 0;
        try {
          await this.persistPending(entry);
        } catch {
          break;
        }
      }
    })();
    this.pendingFlushEntries.add(entry);
    try {
      await entry.flushPromise;
    } catch (error) {
      retryNeeded = true;
      this.output?.appendLine(`Could not synchronize ${entry.path}: ${error.message}`);
    } finally {
      entry.flushing = false;
      entry.flushPromise = null;
      this.pendingFlushEntries.delete(entry);
      if (retryNeeded) this.schedulePendingRetry(entry);
    }
  }

  setParticipants(items) {
    this.participants = new Map(items.map((participant) => [participant.participantId ?? participant.id, participant]));
    const activeIds = new Set(this.participants.keys());
    for (const entry of this.entries.values()) {
      for (const participantId of entry.remoteAwareness.keys()) {
        if (!activeIds.has(participantId)) entry.remoteAwareness.delete(participantId);
      }
      this.renderAwareness(entry);
    }
    for (const [participantId, decoration] of this.decorations) {
      if (!activeIds.has(participantId)) {
        decoration.dispose();
        this.decorations.delete(participantId);
      }
    }
  }

  handleLocalSelection(event) {
    const editor = event.textEditor;
    if (!editor?.document) return;
    const entry = this.byUri.get(editor.document.uri.toString());
    if (!entry || !entry.openSent || !entry.synced) return;
    const selection = event.selections?.[0] ?? editor.selection;
    if (!selection) return;
    entry.pendingAwareness = this.createAwarenessState(entry, selection);
    if (entry.awarenessTimer) return;
    entry.awarenessTimer = setTimeout(() => {
      entry.awarenessTimer = null;
      if (!entry.pendingAwareness || !entry.openSent) return;
      this.sendMessage("document.awareness", { documentId: entry.documentId, state: entry.pendingAwareness });
      entry.pendingAwareness = null;
    }, 50);
  }

  normalizedIndexAt(entry, position) {
    const lines = normalizeText(entry.document.getText()).split("\n");
    const line = Math.min(Math.max(position.line, 0), Math.max(0, lines.length - 1));
    const character = Math.min(Math.max(position.character, 0), lines[line].length);
    let index = character;
    for (let current = 0; current < line; current += 1) index += lines[current].length + 1;
    return Math.min(index, entry.text.length);
  }

  encodeRelativePosition(entry, position) {
    const relative = Y.createRelativePositionFromTypeIndex(
      entry.text,
      this.normalizedIndexAt(entry, position)
    );
    return Buffer.from(Y.encodeRelativePosition(relative)).toString("base64");
  }

  createAwarenessState(entry, selection) {
    return {
      cursor: { line: selection.active.line, character: selection.active.character },
      selection: {
        anchorLine: selection.anchor.line, anchorCharacter: selection.anchor.character,
        activeLine: selection.active.line, activeCharacter: selection.active.character
      },
      relative: {
        cursor: this.encodeRelativePosition(entry, selection.active),
        anchor: this.encodeRelativePosition(entry, selection.anchor),
        active: this.encodeRelativePosition(entry, selection.active)
      }
    };
  }

  sendAwarenessForEntry(entry) {
    const editor = this.vscode.window?.visibleTextEditors?.find(
      (item) => item.document.uri.toString() === entry.uriKey
    );
    const selection = editor?.selections?.[0] ?? editor?.selection;
    if (!selection || !entry.openSent || !entry.synced) return;
    this.sendMessage("document.awareness", {
      documentId: entry.documentId,
      state: this.createAwarenessState(entry, selection)
    });
  }

  resolveRelativePosition(entry, encoded) {
    if (typeof encoded !== "string") return null;
    try {
      const relative = Y.decodeRelativePosition(Buffer.from(encoded, "base64"));
      const absolute = Y.createAbsolutePositionFromRelativePosition(relative, entry.ydoc);
      if (!absolute || absolute.type !== entry.text) return null;
      const text = entry.text.toString();
      const index = Math.min(Math.max(absolute.index, 0), text.length);
      const prefix = text.slice(0, index);
      const line = prefix.split("\n").length - 1;
      const character = index - (prefix.lastIndexOf("\n") + 1);
      const extraCarriageReturns = entry.document.eol === this.vscode.EndOfLine.CRLF
        ? (prefix.match(/\n/g) ?? []).length : 0;
      return entry.document.positionAt(index + extraCarriageReturns);
    } catch {
      return null;
    }
  }

  getDecoration(participantId, participant) {
    let decoration = this.decorations.get(participantId);
    if (decoration) return decoration;
    const palette = ["#3B82F6", "#16A34A", "#D97706", "#9333EA", "#DB2777", "#0891B2", "#DC2626", "#4F46E5"];
    let hash = 0;
    for (const character of participantId) hash = ((hash * 31) + character.charCodeAt(0)) >>> 0;
    const color = palette[hash % palette.length];
    const label = String(participant?.displayName ?? "Collaborator").slice(0, 24);
    decoration = this.vscode.window.createTextEditorDecorationType({
      backgroundColor: color + "22", borderColor: color, borderStyle: "solid", borderWidth: "1px",
      overviewRulerColor: color, overviewRulerLane: this.vscode.OverviewRulerLane.Right,
      after: { contentText: " " + label, color }
    });
    this.decorations.set(participantId, decoration);
    return decoration;
  }

  renderAwareness(entry) {
    const editors = (this.vscode.window?.visibleTextEditors ?? []).filter(
      (editor) => editor.document.uri.toString() === entry.uriKey
    );
    for (const [participantId, state] of entry.remoteAwareness) {
      const participant = this.participants.get(participantId);
      if (participantId === this.session.participantId) continue;
      const decoration = this.getDecoration(participantId, participant);
      const lineCount = Math.max(1, entry.document.lineCount ?? 1);
      const toPosition = (line, character) => {
        const safeLine = Math.min(Math.max(0, line), lineCount - 1);
        const maxCharacter = entry.document.lineAt ? entry.document.lineAt(safeLine).text.length : character;
        return new this.vscode.Position(safeLine, Math.min(Math.max(0, character), maxCharacter));
      };
      const ranges = [];
      const relativeAnchor = state.relative
        ? this.resolveRelativePosition(entry, state.relative.anchor) : null;
      const relativeActive = state.relative
        ? this.resolveRelativePosition(entry, state.relative.active) : null;
      const relativeCursor = state.relative
        ? this.resolveRelativePosition(entry, state.relative.cursor) : null;
      if (relativeAnchor && relativeActive) {
        ranges.push(new this.vscode.Range(relativeAnchor, relativeActive));
      } else if (state.selection) {
        ranges.push(new this.vscode.Range(
          toPosition(state.selection.anchorLine, state.selection.anchorCharacter),
          toPosition(state.selection.activeLine, state.selection.activeCharacter)
        ));
      }
      if (relativeCursor) {
        ranges.push(new this.vscode.Range(relativeCursor, relativeCursor));
      } else if (state.cursor) {
        const cursor = toPosition(state.cursor.line, state.cursor.character);
        ranges.push(new this.vscode.Range(cursor, cursor));
      }
      for (const editor of editors) editor.setDecorations(decoration, ranges);
    }
    for (const [participantId, decoration] of this.decorations) {
      if (!entry.remoteAwareness.has(participantId)) {
        for (const editor of editors) editor.setDecorations(decoration, []);
      }
    }
  }

  renderAllAwareness() {
    for (const entry of this.entries.values()) this.renderAwareness(entry);
  }

  clearEntryDecorations(entry) {
    const editors = (this.vscode.window?.visibleTextEditors ?? []).filter(
      (editor) => editor.document.uri.toString() === entry.uriKey
    );
    for (const decoration of this.decorations.values()) {
      for (const editor of editors) editor.setDecorations(decoration, []);
    }
  }
  async handleMessage(message) {
    const payload = message.payload ?? {};
    if (message.type === "protocol.error") {
      this.output?.appendLine("Server protocol error: " + payload.code + " — " + payload.message);
      if (payload.code === "DOCUMENT_STALE" || payload.code === "READ_ONLY") {
        const operationId = payload.transferId ?? payload.operationId;
        const entry = typeof operationId === "string"
          ? [...this.entries.values()].find((candidate) => candidate.pendingUpdates.some((item) => item.operationId === operationId))
          : null;
        if (entry) {
          entry.retryBlocked = true;
          if (payload.code === "DOCUMENT_STALE") entry.synced = false;
          this.cancelPendingRetry(entry);
        }
      }
      if (payload.code === "DOCUMENT_STALE") {
        this.output?.appendLine(
          "Your editor buffer was not discarded. Keep local edits, reopen the collaboration document to synchronize, then review and retry your changes."
        );
      }
      return;
    }
    const entry = this.entries.get(payload.documentId);
    if (!entry) return;
    if (message.type === "document.update.rejected") {
      this.output?.appendLine(
        `Server did not confirm the pending update for ${entry.path}: ${payload.code} — ${payload.message}`
      );
      if (payload.code === "DOCUMENT_STALE" || payload.code === "READ_ONLY") {
        entry.retryBlocked = true;
        if (payload.code === "DOCUMENT_STALE") entry.synced = false;
        this.cancelPendingRetry(entry);
      }
      return;
    }
    if (message.type === "document.awareness.remove") {
      entry.remoteAwareness.delete(payload.participantId);
      this.renderAwareness(entry);
      return;
    }
    if (message.type === "document.awareness") {
      entry.remoteAwareness.set(message.senderId, payload.state);
      this.renderAwareness(entry);
      return;
    }
    if (message.type === "document.sync.response") {
      entry.initialSyncing = true;
      entry.serverStateVector = Buffer.from(payload.stateVectorBase64, "base64");
      Y.applyUpdate(entry.ydoc, Buffer.from(payload.updateBase64, "base64"), REMOTE_ORIGIN);
      await this.finishSync(entry);
    } else if (message.type === "document.update") {
      Y.applyUpdate(entry.ydoc, Buffer.from(payload.updateBase64, "base64"), REMOTE_ORIGIN);
    } else if (message.type === "protocol.error") {
      this.output?.appendLine(`Server rejected document operation for ${entry.path}: ${payload.code} — ${payload.message}`);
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
    this.cancelPendingRetry(entry);
    entry.retryAttempt = 0;
    entry.retryBlocked = false;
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

    let oversizedRecoveryState = entry.pendingBytes > MAX_PENDING_BYTES || Boolean(entry.persistenceError);
    if (oversizedRecoveryState) {
      entry.retryBlocked = true;
      this.output?.appendLine(
        "Pending recovery for " + entry.path +
        " is not durably writable within the 16 MiB limit or due to a prior storage error. The document remains unsynchronized; keep this editor open and resolve recovery before continuing."
      );
    }
    if (!oversizedRecoveryState && this.session.role !== "viewer" && entry.serverStateVector && entry.pendingUpdates.length === 0) {
      const missingFromServer = Y.encodeStateAsUpdate(entry.ydoc, entry.serverStateVector);
      if (missingFromServer.byteLength > MAX_PENDING_BYTES) {
        // Do not create an operation that cannot be durably appended to the
        // recovery journal or accepted as one bounded transfer. Keep the Yjs
        // document/editor state intact and require a later bounded recovery
        // strategy rather than marking this document synchronized.
        oversizedRecoveryState = true;
        entry.retryBlocked = true;
        this.output?.appendLine(
          "Unsynchronized Yjs state for " + entry.path +
          " exceeds the 16 MiB recovery/transfer limit. The document remains unsynchronized; keep this editor open and export/recover the edits before continuing."
        );
      } else if (missingFromServer.byteLength > 2) {
        entry.pendingUpdates = [{ bytes: missingFromServer, operationId: randomUUID() }];
        entry.pendingBytes = missingFromServer.byteLength;
      } else {
        entry.pendingUpdates = [];
        entry.pendingBytes = 0;
      }
    }
    // A reconnect may reconstruct a fresh operation from the local Yjs
    // state vector even when no editor change event fired in this process.
    // Persist that operation before flushPending can send it; otherwise the
    // server may accept an update that has no durable recovery record/ACK target.
    if (!oversizedRecoveryState && this.recoveryStore && entry.pendingUpdates.length > 0) {
      try {
        await this.persistPending(entry);
      } catch (error) {
        oversizedRecoveryState = true;
        entry.retryBlocked = true;
        entry.synced = false;
        this.output?.appendLine(
          `Could not persist reconstructed pending edits for ${entry.path}: ${error.message}`
        );
      }
    }
    entry.synced = !oversizedRecoveryState;
    this.sendAwarenessForEntry(entry);
    if (!oversizedRecoveryState) await this.flushPending(entry);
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
      this.renderAwareness(entry);
    } finally {
      entry.applyingRemote = false;
    }
  }

  async getPendingOperationCount() {
    if (this.recoveryStore) return this.recoveryStore.countOperations(this.session.sessionId);
    return [...this.entries.values()].reduce((total, entry) => total + entry.pendingUpdates.length, 0);
  }

  async flushPendingAndVerify() {
    await this.flushRecovery();
    for (const entry of this.entries.values()) {
      if (entry.pendingUpdates.length > 0 && entry.synced && this.session.role !== "viewer") {
        await this.flushPending(entry);
      }
    }
    await this.flushRecovery();
    return this.getPendingOperationCount();
  }

  async flushRecovery() {
    const entries = new Set([...this.entries.values(), ...this.pendingPersistenceEntries, ...this.pendingFlushEntries]);
    await Promise.all([...entries].map(async (entry) => {
      await entry.recoveryReady;
      // An update may already be in flight awaiting its server ACK. Do not let
      // shutdown/leave finish before that ACK path has updated the local journal.
      const flush = entry.flushPromise;
      if (flush) await flush;
      while (true) {
        const revision = entry.persistenceRevision;
        const queue = entry.persistenceQueue;
        await queue;
        if (entry.recoveryError) throw entry.recoveryError;
        if (entry.persistenceError) throw entry.persistenceError;
        // An edit may have queued another save while the previous write was pending.
        // Repeat until the queue observed here is still the latest scheduled write.
        if (revision === entry.persistenceRevision && queue === entry.persistenceQueue) break;
      }
    }));
  }

  stop() {
    for (const entry of this.entries.values()) {
      if (entry.openSent) this.sendMessage("document.close", { documentId: entry.documentId });
      if (entry.awarenessTimer) clearTimeout(entry.awarenessTimer);
      this.cancelPendingRetry(entry);
      this.clearEntryDecorations(entry);
      entry.ydoc.destroy();
    }
    this.entries.clear();
    this.byUri.clear();
    for (const decoration of this.decorations.values()) decoration.dispose();
    this.decorations.clear();
    this.participants.clear();
    for (const disposable of this.disposables.splice(0)) disposable.dispose();
    this.started = false;
  }
}

module.exports = { DocumentSyncManager };
