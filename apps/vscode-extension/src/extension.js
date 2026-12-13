const vscode = require("vscode");
const WebSocket = require("ws");
const { createHash, randomUUID } = require("node:crypto");
const { DocumentSyncManager } = require("./document-sync");
const { DocumentRecoveryStore } = require("./document-recovery-store");
const { DocumentTransferReceiver } = require("./document-transfer");
const { applyParticipantRoles } = require("./participant-roles");
const { SharedTerminalManager } = require("./shared-terminal-manager");
const { resolveServerUrl } = require("./server-url");

const CREDENTIALS_KEY = "collaborationPlatform.credentials";
const LEGACY_TOKEN_KEY = "collaborationPlatform.accessToken";
const LEGACY_REFRESH_TOKEN_KEY = "collaborationPlatform.refreshToken";
const SESSION_KEY = "collaborationPlatform.session";
const WORKSPACE_SYNC_CONSENT_KEY = "collaborationPlatform.workspaceSyncConsent";
const LEAVE_RECOVERY_KEY = "collaborationPlatform.leaveRecoveryPending";

function accessibleTreeItem(label, tooltip = label) {
  const item = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None);
  item.tooltip = tooltip;
  item.accessibilityInformation = { label: tooltip, role: "treeitem" };
  return item;
}

function localizedRole(role) {
  const labels = {
    owner: vscode.l10n.t("Owner"),
    editor: vscode.l10n.t("Editor"),
    viewer: vscode.l10n.t("Viewer")
  };
  return labels[role] ?? role;
}

function localizedParticipantState(state) {
  if (state === "focused") return vscode.l10n.t("Focused");
  if (state === "idle") return vscode.l10n.t("Idle");
  return vscode.l10n.t("Active");
}

function localizedConnectionState(state) {
  const labels = {
    connecting: vscode.l10n.t("Connecting"),
    connected: vscode.l10n.t("Connected"),
    reconnecting: vscode.l10n.t("Reconnecting"),
    offline: vscode.l10n.t("Offline")
  };
  return labels[state] ?? vscode.l10n.t("Offline");
}

function localizedConnectionCount(count) {
  return count === 1 ? vscode.l10n.t("1 connection") : vscode.l10n.t("{0} connections", count);
}

function serverUrl() {
  const configured = vscode.workspace.getConfiguration("collaborationPlatform")
    .get("serverUrl", "http://127.0.0.1:4317");
  return resolveServerUrl(configured);
}

async function api(path, options = {}) {
  const response = await fetch(`${serverUrl()}${path}`, {
    ...options,
    headers: { "content-type": "application/json", ...(options.headers || {}) }
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(body.error || `Server returned HTTP ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return body;
}

class RealtimeConnection {
  constructor({ session, token, onState, onParticipants, onRoleChanged, onDocumentMessage, onDocumentTransfer, onTransferError, onTerminalMessage }) {
    this.session = session;
    this.token = token;
    this.onState = onState;
    this.onParticipants = onParticipants;
    this.onRoleChanged = onRoleChanged;
    this.onDocumentMessage = onDocumentMessage;
    this.onDocumentTransfer = onDocumentTransfer;
    this.onTransferError = onTransferError;
    this.onTerminalMessage = onTerminalMessage;
    this.transferReceiver = new DocumentTransferReceiver();
    this.sendQueue = Promise.resolve();
    this.pendingDocumentAcks = new Map();
    this.socket = null;
    this.stopped = false;
    this.retry = 0;
    this.timer = null;
    this.participants = new Map([[session.participantId, {
      participantId: session.participantId,
      displayName: session.displayName,
      role: session.role,
      state: "active",
      self: true
    }]]);
  }

  start() { this.connect(); }

  connect() {
    if (this.stopped) return;
    this.transferReceiver?.close();
    this.transferReceiver = new DocumentTransferReceiver();
    const url = new URL(serverUrl());
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.pathname = "/v1/realtime";
    url.search = "";
    this.onState("connecting");
    const socket = new WebSocket(url.toString(), {
      headers: { authorization: `Bearer ${this.token}` },
      handshakeTimeout: 5000,
      maxPayload: 96 * 1024
    });
    this.socket = socket;

    socket.on("open", () => {
      if (this.socket !== socket) return;
      this.retry = 0;
      this.onState("connected");
    });
    socket.on("message", (raw) => {
      // Ignore frames from superseded connections; they must not mutate the
      // current session state or resolve operations sent on a newer socket.
      if (this.socket !== socket) return;
      let event;
      try { event = JSON.parse(raw.toString()); } catch { return; }
      if (event.type === "session.snapshot" && Array.isArray(event.participants)) {
        this.participants = new Map([[this.session.participantId, this.participants.get(this.session.participantId)]]);
        for (const item of event.participants) {
          const previous = this.participants.get(item.participantId);
          this.participants.set(item.participantId, {
            ...item,
            role: item.role ?? previous?.role ?? (item.participantId === this.session.participantId ? this.session.role : "viewer"),
            self: item.participantId === this.session.participantId
          });
        }
        this.publishParticipants();
      } else if (event.type === "session.join") {
        this.participants.set(event.payload.participantId, {
          participantId: event.payload.participantId,
          displayName: event.payload.displayName,
          role: "viewer",
          state: "active",
          self: false
        });
        this.publishParticipants();
      } else if (event.type === "session.leave") {
        this.participants.delete(event.senderId);
        this.publishParticipants();
      } else if (event.type === "presence.update") {
        const participant = this.participants.get(event.senderId);
        if (participant) {
          this.participants.set(event.senderId, { ...participant, state: event.payload.state });
          this.publishParticipants();
        }
      } else if (event.type === "permission.changed") {
        const participant = this.participants.get(event.payload.participantId);
        if (participant) {
          this.participants.set(event.payload.participantId, { ...participant, role: event.payload.role });
          if (participant.self) {
            this.session = { ...this.session, role: event.payload.role };
            const result = this.onRoleChanged?.({
              participantId: event.payload.participantId,
              role: event.payload.role
            });
            result?.catch?.(() => {});
          }
          this.publishParticipants();
        }
      } else if (event.type === "document.transfer.start") {
        try { this.transferReceiver.start(event.payload); }
        catch (error) { this.onTransferError?.(error); }
      } else if (event.type === "document.transfer.chunk") {
        try { this.transferReceiver.addChunk(event.payload); }
        catch (error) { this.onTransferError?.(error); }
      } else if (event.type === "document.transfer.complete") {
        try {
          const transfer = this.transferReceiver.complete(event.payload);
          const result = this.onDocumentTransfer?.(transfer);
          result?.catch?.((error) => this.onTransferError?.(error));
        } catch (error) { this.onTransferError?.(error); }
      } else if (event.type === "document.transfer.abort") {
        try { this.transferReceiver.abort(event.payload); }
        catch (error) { this.onTransferError?.(error); }
      } else if (event.type.startsWith("terminal.")) {
        try {
          const result = this.onTerminalMessage?.(event);
          result?.catch?.((error) => this.onTransferError?.(error));
        } catch (error) { this.onTransferError?.(error); }
      } else if (event.type === "document.update.ack" || event.type === "document.transfer.ack") {
        const operationId = event.payload?.operationId ?? event.payload?.transferId;
        const pending = this.pendingDocumentAcks.get(operationId);
        if (pending?.socket === socket) {
          clearTimeout(pending.timer);
          this.pendingDocumentAcks.delete(operationId);
          pending.resolve(true);
        }
        try {
          const result = this.onDocumentMessage?.(event);
          result?.catch?.((error) => this.onTransferError?.(error));
        } catch (error) { this.onTransferError?.(error); }
      } else if (event.type === "document.update.rejected") {
        const pending = this.pendingDocumentAcks.get(event.payload?.operationId);
        if (pending?.socket === socket) {
          clearTimeout(pending.timer);
          this.pendingDocumentAcks.delete(event.payload.operationId);
          pending.resolve(false);
        }
        try {
          const result = this.onDocumentMessage?.(event);
          result?.catch?.((error) => this.onTransferError?.(error));
        } catch (error) { this.onTransferError?.(error); }
      } else if (event.type.startsWith("document.") || event.type === "protocol.error") {
        if (event.type === "protocol.error") {
          const operationId = event.payload?.transferId ?? event.payload?.operationId;
          const pending = typeof operationId === "string" ? this.pendingDocumentAcks.get(operationId) : null;
          if (pending?.socket === socket) {
            clearTimeout(pending.timer);
            this.pendingDocumentAcks.delete(operationId);
            pending.resolve(false);
          }
        }
        try {
          const result = this.onDocumentMessage?.(event);
          result?.catch?.((error) => this.onTransferError?.(error));
        } catch (error) { this.onTransferError?.(error); }
      }
    });
    socket.on("error", () => {});
    socket.on("close", () => {
      // A superseded socket can close after a replacement has connected.
      // Only the current socket owns the receiver, pending ACKs and retry loop.
      if (this.socket !== socket) return;
      this.transferReceiver.close();
      for (const [operationId, pending] of this.pendingDocumentAcks) {
        if (pending.socket !== socket) continue;
        clearTimeout(pending.timer);
        this.pendingDocumentAcks.delete(operationId);
        pending.resolve(false);
      }
      if (this.stopped) return;
      this.onState("reconnecting");
      const delay = Math.min(1000 * (2 ** this.retry), 30_000);
      this.retry += 1;
      this.timer = setTimeout(() => this.connect(), delay);
    });
  }

  updateToken(token) {
    this.token = token;
    if (this.socket && this.socket.readyState < WebSocket.CLOSING) {
      this.socket.close(4001, "Access credential rotated.");
    }
  }

  createMessage(type, payload) {
    return { protocolVersion: 1, messageId: randomUUID(), sessionId: this.session.sessionId,
      senderId: this.session.participantId, sentAt: new Date().toISOString(), type, payload };
  }

  sendMessage(type, payload) {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN || this.socket.bufferedAmount > 2 * 1024 * 1024) return false;
    try {
      this.socket.send(JSON.stringify(this.createMessage(type, payload)));
      return true;
    } catch {
      return false;
    }
  }

  sendMessageAsync(type, payload, socket = this.socket) {
    if (!socket || socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > 2 * 1024 * 1024) return Promise.resolve(false);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), 5000);
      socket.send(JSON.stringify(this.createMessage(type, payload)), (error) => {
        clearTimeout(timer);
        resolve(!error && socket.readyState === WebSocket.OPEN);
      });
    });
  }

  waitForDocumentAck(operationId, socket, send) {
    if (this.pendingDocumentAcks.has(operationId)) return Promise.resolve(false);
    return new Promise((resolve) => {
      const pending = { resolve, timer: null, socket };
      pending.timer = setTimeout(() => {
        if (this.pendingDocumentAcks.get(operationId) !== pending) return;
        this.pendingDocumentAcks.delete(operationId);
        resolve(false);
      }, 15000);
      this.pendingDocumentAcks.set(operationId, pending);
      const settleAsNotSent = () => {
        // Never let a delayed send callback from an old socket remove a newer
        // retry that happens to reuse the same idempotency operation ID.
        if (this.pendingDocumentAcks.get(operationId) !== pending) return;
        clearTimeout(pending.timer);
        this.pendingDocumentAcks.delete(operationId);
        pending.resolve(false);
      };
      Promise.resolve(send()).then((sent) => {
        if (!sent) settleAsNotSent();
      }).catch(settleAsNotSent);
    });
  }

  sendDocumentUpdate(documentId, update, clientSequence, operationId) {
    const operation = this.sendQueue.then(() => this.sendDocumentUpdateInternal(documentId, update, clientSequence, operationId));
    this.sendQueue = operation.catch(() => false);
    return operation;
  }

  async sendDocumentUpdateInternal(documentId, update, clientSequence, operationId) {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN || !operationId) return false;
    const bytes = Buffer.from(update);
    if (bytes.byteLength < 1 || bytes.byteLength > 16 * 1024 * 1024) return false;
    if (bytes.byteLength <= 64 * 1024) {
      return this.waitForDocumentAck(operationId, socket, () =>
        this.sendMessageAsync("document.update", {
          documentId, operationId, updateBase64: bytes.toString("base64"), clientSequence
        }, socket));
    }
    const transferId = operationId;
    const chunkSize = 48 * 1024;
    const started = await this.sendMessageAsync("document.transfer.start", {
      documentId, transferId, totalBytes: bytes.byteLength, chunkSize,
      sha256: createHash("sha256").update(bytes).digest("hex")
    }, socket);
    if (!started) return false;
    const totalChunks = Math.ceil(bytes.byteLength / chunkSize);
    for (let index = 0; index < totalChunks; index += 1) {
      const chunk = bytes.subarray(index * chunkSize, (index + 1) * chunkSize);
      const sent = await this.sendMessageAsync("document.transfer.chunk", {
        documentId, transferId, chunkIndex: index, dataBase64: chunk.toString("base64")
      }, socket);
      if (!sent) return false;
    }
    return this.waitForDocumentAck(operationId, socket, () =>
      this.sendMessageAsync("document.transfer.complete", { documentId, transferId }, socket));
  }
  publishParticipants() { this.onParticipants([...this.participants.values()]); }

  getParticipantRole(participantId) {
    return this.participants.get(participantId)?.role ?? null;
  }

  getParticipant(participantId) {
    return this.participants.get(participantId) ?? null;
  }

  applyParticipantRoles(sessionParticipants) {
    this.participants = applyParticipantRoles(this.participants, sessionParticipants);
    this.publishParticipants();
  }

  stop() {
    this.stopped = true;
    this.transferReceiver.close();
    if (this.timer) clearTimeout(this.timer);
    if (this.socket && this.socket.readyState < WebSocket.CLOSING) {
      this.socket.close(1000, "Extension session ended.");
    }
    this.onState("offline");
  }
}

class SessionsProvider {
  constructor(context) {
    this.context = context;
    this.participants = [];
    this.connectionState = "offline";
    this._onDidChangeTreeData = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._onDidChangeTreeData.event;
  }
  refresh() { this._onDidChangeTreeData.fire(); }
  setParticipants(items) {
    this.participants = Array.isArray(items) ? items : [];
    this.refresh();
  }
  setConnectionState(state) {
    this.connectionState = state;
    this.refresh();
  }
  getTreeItem(element) { return element; }
  getChildren() {
    const session = this.context.globalState.get(SESSION_KEY);
    if (!session) return [accessibleTreeItem(vscode.l10n.t("No active session"))];
    const summary = summarizeSessionParticipants(this.participants);
    const pendingLeave = this.context.globalState.get(LEAVE_RECOVERY_KEY);
    const items = [
      accessibleTreeItem(vscode.l10n.t("Session {0}", session.sessionId.slice(0, 8))),
      accessibleTreeItem(vscode.l10n.t("Connection: {0}", localizedConnectionState(this.connectionState))),
      accessibleTreeItem(vscode.l10n.t("Your role: {0}", localizedRole(session.role))),
      accessibleTreeItem(vscode.l10n.t("Connected as: {0}", session.displayName)),
      accessibleTreeItem(vscode.l10n.t("Participants: {0}", summary.participants)),
      accessibleTreeItem(vscode.l10n.t(
        "Roles: {0} owners · {1} editors · {2} viewers",
        summary.owners, summary.editors, summary.viewers
      )),
      accessibleTreeItem(vscode.l10n.t(
        "Activity: {0} focused · {1} idle · {2} active",
        summary.focused, summary.idle, summary.active
      )),
      accessibleTreeItem(vscode.l10n.t("Connections: {0}", summary.connections))
    ];
    if (pendingLeave?.sessionId === session.sessionId) {
      items.splice(1, 0, accessibleTreeItem(
        vscode.l10n.t("Server session ended · local recovery pending"),
        vscode.l10n.t("Offline recovery mode. Resolve local storage errors, then run Leave Session again to finish cleanup. Keep this VS Code window open until pending edits are saved.")
      ));
    }
    return items;
  }
}

class ParticipantsProvider {
  constructor(context) {
    this.context = context;
    this.items = [];
    this._onDidChangeTreeData = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._onDidChangeTreeData.event;
  }
  setParticipants(items) {
    this.items = items;
    this._onDidChangeTreeData.fire();
  }
  getTreeItem(element) { return element; }
  getChildren() {
    if (this.items.length === 0) return [accessibleTreeItem(vscode.l10n.t("No online participants"))];
    const canManage = this.context.globalState.get(SESSION_KEY)?.role === "owner";
    return this.items.map((participant) => {
      const role = localizedRole(participant.role);
      const selfLabel = participant.self ? ` · ${vscode.l10n.t("you")}` : "";
      const state = localizedParticipantState(participant.state);
      const connections = Number.isSafeInteger(participant.connections) && participant.connections > 1
        ? participant.connections : 1;
      const item = accessibleTreeItem(
        `${participant.displayName} · ${role}${selfLabel}`,
        `${participant.displayName}, ${role}, ${state}, ${localizedConnectionCount(connections)}`
      );
      item.description = connections > 1
        ? `${state} · ${localizedConnectionCount(connections)}`
        : state;
      item.contextValue = canManage && !participant.self
        ? "collaborationManagedParticipant" : "collaborationParticipant";
      item.participantId = participant.participantId;
      item.participantRole = participant.role;
      item.participantName = participant.displayName;
      return item;
    });
  }
}

function activate(context) {
  const sessions = new SessionsProvider(context);
  const participants = new ParticipantsProvider(context);
  const sessionsView = vscode.window.createTreeView("collaborationPlatform.sessions", { treeDataProvider: sessions });
  const participantsView = vscode.window.createTreeView("collaborationPlatform.participants", { treeDataProvider: participants });
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  const output = vscode.window.createOutputChannel("Collaboration Platform");
  let realtime = null;
  let documentSync = null;
  let terminalManager = null;
  let connectionState = "offline";
  let presenceFocused = vscode.window.state.focused;
  let presenceActivityTimer = null;
  let lastPresenceActivity = null;
  let credentialRefreshTimer = null;
  let credentialRefreshInFlight = null;
  let credentialFailureHandled = false;

  async function countSessionRecoveryOperations(sessionId) {
    const recoveryStore = new DocumentRecoveryStore({ storagePath: context.globalStorageUri.fsPath });
    const archive = await recoveryStore.exportAll();
    return archive.journals
      .filter((journal) => journal.sessionId === sessionId)
      .reduce((total, journal) => total + journal.operations.length, 0);
  }

  function publishPresenceActivity() {
    if (presenceActivityTimer) clearTimeout(presenceActivityTimer);
    presenceActivityTimer = setTimeout(() => {
      presenceActivityTimer = null;
      if (!realtime) return;
      const payload = { state: presenceFocused ? "focused" : "idle" };
      const editor = presenceFocused && documentSync ? vscode.window.activeTextEditor : null;
      if (editor) {
        const documentUri = editor.document.uri.toString();
        const position = editor.selection.active;
        if (documentUri.length <= 2_048 && documentSync.isDocumentShared(documentUri)) {
          payload.cursor = {
            documentUri,
            line: position.line,
            character: position.character
          };
        }
      }
      const signature = JSON.stringify(payload);
      if (signature === lastPresenceActivity) return;
      if (realtime.sendMessage("presence.update", payload)) lastPresenceActivity = signature;
    }, 750);
  }

  const refresh = () => {
    const active = Boolean(context.globalState.get(SESSION_KEY));
    const labels = {
      connecting: vscode.l10n.t("Connecting"),
      connected: vscode.l10n.t("Connected"),
      reconnecting: vscode.l10n.t("Reconnecting"),
      offline: vscode.l10n.t("Offline")
    };
    status.text = `$(radio-tower) ${vscode.l10n.t("Collaboration")}: ${active ? labels[connectionState] : labels.offline}`;
    status.tooltip = active
      ? vscode.l10n.t("Collaboration session · {0}", labels[connectionState])
      : vscode.l10n.t("No active collaboration session");
    sessions.setConnectionState(active ? connectionState : "offline");
  };

  function setConnectionState(state) {
    connectionState = state;
    refresh();
  }

  async function readCredentials() {
    const stored = await context.secrets.get(CREDENTIALS_KEY);
    if (stored) {
      try { return JSON.parse(stored); } catch { return null; }
    }
    const accessToken = await context.secrets.get(LEGACY_TOKEN_KEY);
    const refreshToken = await context.secrets.get(LEGACY_REFRESH_TOKEN_KEY);
    if (!accessToken || !refreshToken) return null;
    const session = context.globalState.get(SESSION_KEY) ?? {};
    const migrated = {
      accessToken, refreshToken, operationId: randomUUID(),
      accessExpiresAt: session.accessExpiresAt,
      refreshExpiresAt: session.refreshExpiresAt,
      refreshAbsoluteExpiresAt: session.refreshAbsoluteExpiresAt
    };
    await context.secrets.store(CREDENTIALS_KEY, JSON.stringify(migrated));
    await context.secrets.delete(LEGACY_TOKEN_KEY);
    await context.secrets.delete(LEGACY_REFRESH_TOKEN_KEY);
    return migrated;
  }

  async function storeCredentials(credentials) {
    await context.secrets.store(CREDENTIALS_KEY, JSON.stringify(credentials));
    await context.secrets.delete(LEGACY_TOKEN_KEY).catch(() => {});
    await context.secrets.delete(LEGACY_REFRESH_TOKEN_KEY).catch(() => {});
  }

  async function clearCredentials() {
    await context.secrets.delete(CREDENTIALS_KEY).catch(() => {});
    await context.secrets.delete(LEGACY_TOKEN_KEY).catch(() => {});
    await context.secrets.delete(LEGACY_REFRESH_TOKEN_KEY).catch(() => {});
  }

  function scheduleCredentialRefresh(session) {
    if (credentialRefreshTimer) clearTimeout(credentialRefreshTimer);
    credentialRefreshTimer = null;
    const expiresAt = Date.parse(session?.accessExpiresAt);
    if (!Number.isFinite(expiresAt)) return;
    const remaining = Math.max(0, expiresAt - Date.now());
    credentialRefreshTimer = setTimeout(() => {
      credentialRefreshTimer = null;
      void refreshCredentials(session.accessExpiresAt).catch((error) => handleCredentialFailure(error));
    }, Math.max(1_000, Math.floor(remaining * 0.7)));
  }

  async function persistCredentialPair(result, currentSession) {
    const credentials = {
      accessToken: result.accessToken,
      refreshToken: result.refreshToken,
      operationId: randomUUID(),
      accessExpiresAt: result.accessExpiresAt,
      refreshExpiresAt: result.refreshExpiresAt,
      refreshAbsoluteExpiresAt: result.refreshAbsoluteExpiresAt
    };
    try {
      await storeCredentials(credentials);
    } catch (error) {
      await clearCredentials();
      throw error;
    }
    const updatedSession = {
      ...currentSession,
      accessExpiresAt: credentials.accessExpiresAt,
      refreshExpiresAt: credentials.refreshExpiresAt,
      refreshAbsoluteExpiresAt: credentials.refreshAbsoluteExpiresAt
    };
    await context.globalState.update(SESSION_KEY, updatedSession);
    if (realtime) {
      realtime.session = updatedSession;
      realtime.updateToken(credentials.accessToken);
    }
    if (documentSync) documentSync.session = updatedSession;
    credentialFailureHandled = false;
    scheduleCredentialRefresh(updatedSession);
    return updatedSession;
  }

  async function waitForOtherWindowRotation(previousRefreshToken) {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const latest = await readCredentials();
      if (latest?.refreshToken && latest.refreshToken !== previousRefreshToken) {
        const session = context.globalState.get(SESSION_KEY);
        if (!session) return null;
        try {
          await api(`/v1/sessions/${encodeURIComponent(session.sessionId)}`, {
            headers: { authorization: `Bearer ${latest.accessToken}` }
          });
        } catch { return null; }
        const updatedSession = {
          ...session,
          accessExpiresAt: latest.accessExpiresAt,
          refreshExpiresAt: latest.refreshExpiresAt,
          refreshAbsoluteExpiresAt: latest.refreshAbsoluteExpiresAt
        };
        await context.globalState.update(SESSION_KEY, updatedSession);
        if (realtime) {
          realtime.session = updatedSession;
          realtime.updateToken(latest.accessToken);
        }
        if (documentSync) documentSync.setSession(updatedSession);
        scheduleCredentialRefresh(updatedSession);
        return latest;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return null;
  }

  async function refreshCredentials(expectedAccessExpiresAt) {
    if (credentialRefreshInFlight) return credentialRefreshInFlight;
    credentialRefreshInFlight = (async () => {
      let session = context.globalState.get(SESSION_KEY);
      const current = await readCredentials();
      if (!session || !current?.refreshToken || !current.operationId) {
        throw new Error(vscode.l10n.t("Session credentials are unavailable. Rejoin with a new invitation."));
      }
      if (expectedAccessExpiresAt && current.accessExpiresAt !== expectedAccessExpiresAt) {
        session = {
          ...session,
          accessExpiresAt: current.accessExpiresAt,
          refreshExpiresAt: current.refreshExpiresAt,
          refreshAbsoluteExpiresAt: current.refreshAbsoluteExpiresAt
        };
        await context.globalState.update(SESSION_KEY, session);
        if (realtime && realtime.token !== current.accessToken) {
          realtime.session = session;
          realtime.updateToken(current.accessToken);
        }
        if (documentSync) documentSync.setSession(session);
        scheduleCredentialRefresh(session);
        return current;
      }
      let result;
      try {
        result = await api("/v1/credentials/refresh", {
          method: "POST",
          body: JSON.stringify({ refreshToken: current.refreshToken, operationId: current.operationId })
        });
      } catch (error) {
        if ([401, 409].includes(error.status)) {
          const rotatedElsewhere = await waitForOtherWindowRotation(current.refreshToken);
          if (rotatedElsewhere) return rotatedElsewhere;
        }
        throw error;
      }
      await persistCredentialPair(result, session);
      return await readCredentials();
    })();
    try {
      return await credentialRefreshInFlight;
    } finally {
      credentialRefreshInFlight = null;
    }
  }

  async function getCurrentAccessToken() {
    const session = context.globalState.get(SESSION_KEY);
    const credentials = await readCredentials();
    const expiresAt = Date.parse(credentials?.accessExpiresAt ?? session?.accessExpiresAt);
    if (session && Number.isFinite(expiresAt) && expiresAt <= Date.now() + 30_000) {
      try {
        await refreshCredentials(credentials.accessExpiresAt);
      } catch (error) {
        await handleCredentialFailure(error);
        throw error;
      }
    }
    return (await readCredentials())?.accessToken;
  }

  async function handleCredentialFailure(error) {
    if (credentialFailureHandled) return;
    credentialFailureHandled = true;
    if (credentialRefreshTimer) clearTimeout(credentialRefreshTimer);
    credentialRefreshTimer = null;
    await clearCredentials();
    await context.globalState.update(SESSION_KEY, undefined);
    stopRealtime({ preserveDocumentSync: true });
    void vscode.window.showWarningMessage(vscode.l10n.t(
      "Session credentials could not be renewed. Rejoin with a fresh invitation. Unsent local edits are being kept in memory."
    ));
    output.appendLine("Session credential renewal failed; participant must rejoin. " + error.message);
  }

  async function reconcileSessionParticipants(sessionParticipants) {
    const session = context.globalState.get(SESSION_KEY);
    if (session) {
      const self = (sessionParticipants ?? []).find((item) =>
        (item.participantId ?? item.id) === session.participantId
      );
      if (self && ["owner", "editor", "viewer"].includes(self.role) && self.role !== session.role) {
        const updatedSession = { ...session, role: self.role };
        await context.globalState.update(SESSION_KEY, updatedSession);
        if (realtime) realtime.session = updatedSession;
        if (documentSync) documentSync.session = updatedSession;
      }
    }
    realtime?.applyParticipantRoles(sessionParticipants);
  }

  function stopRealtime({ preserveDocumentSync = false } = {}) {
    if (credentialRefreshTimer) clearTimeout(credentialRefreshTimer);
    credentialRefreshTimer = null;
    if (preserveDocumentSync) documentSync?.setConnectionAvailable(false);
    if (documentSync && !preserveDocumentSync) documentSync.stop();
    if (!preserveDocumentSync) documentSync = null;
    if (presenceActivityTimer) clearTimeout(presenceActivityTimer);
    presenceActivityTimer = null;
    lastPresenceActivity = null;
    if (terminalManager) {
      void terminalManager.stop();
      terminalManager = null;
    }
    if (realtime) realtime.stop();
    realtime = null;
    participants.setParticipants([]);
    sessions.setParticipants([]);
    setConnectionState("offline");
  }

  function enableDocumentSync(session) {
    if (documentSync) return;
    documentSync = new DocumentSyncManager({
      vscode, session,
      recoveryStore: new DocumentRecoveryStore({ storagePath: context.globalStorageUri.fsPath }),
      sendMessage: (type, payload) => realtime?.sendMessage(type, payload) ?? false,
      sendDocumentUpdate: (documentId, update, sequence, operationId) =>
        realtime?.sendDocumentUpdate(documentId, update, sequence, operationId) ?? Promise.resolve(false),
      output
    });
    documentSync.start();
    if (connectionState === "connected") documentSync.openAll();
    publishPresenceActivity();
  }

  async function startRealtime(session, token) {
    const preserveDocumentSync = documentSync?.session?.sessionId === session.sessionId;
    stopRealtime({ preserveDocumentSync });
    if (documentSync) documentSync.session = session;
    let consent = context.globalState.get(WORKSPACE_SYNC_CONSENT_KEY);
    if (!consent || consent.sessionId !== session.sessionId) {
      const shareWorkspaceFilesLabel = vscode.l10n.t("Share workspace files");
      const choice = await vscode.window.showWarningMessage(
        vscode.l10n.t("Share text from files opened inside this workspace with participants in this collaboration session?"),
        { modal: true },
        shareWorkspaceFilesLabel
      );
      consent = { sessionId: session.sessionId, enabled: choice === shareWorkspaceFilesLabel };
      await context.globalState.update(WORKSPACE_SYNC_CONSENT_KEY, consent);
    }
    realtime = new RealtimeConnection({
      session, token,
      onState: (state) => {
        setConnectionState(state);
        if (state === "reconnecting" && terminalManager) {
          const previous = terminalManager;
          terminalManager = null;
          void previous.stop();
        }
        if (state === "connected") {
          documentSync?.openAll();
          lastPresenceActivity = null;
          publishPresenceActivity();
          if (!terminalManager) {
            terminalManager = new SharedTerminalManager({ vscode, session, realtime, output });
            void terminalManager.start();
          }
        }
      },
      onParticipants: (items) => {
        participants.setParticipants(items);
        sessions.setParticipants(items);
        documentSync?.setParticipants(items);
        terminalManager?.updateParticipants(items);
      },
      onRoleChanged: async ({ participantId, role }) => {
        if (participantId !== session.participantId) return;
        const current = context.globalState.get(SESSION_KEY);
        if (!current || current.role === role) return;
        const updatedSession = { ...current, role };
        await context.globalState.update(SESSION_KEY, updatedSession);
        if (documentSync) documentSync.session = updatedSession;
        refresh();
      },
      onDocumentMessage: (event) => documentSync?.handleMessage(event),
      onDocumentTransfer: (transfer) => documentSync?.handleTransfer(transfer),
      onTransferError: (error) => output.appendLine("Realtime document error: " + error.message),
      onTerminalMessage: (event) => terminalManager?.handleMessage(event)
    });
    if (consent.enabled) enableDocumentSync(session);
    realtime.start();
  }

  context.subscriptions.push(
    vscode.window.onDidChangeWindowState((event) => {
      presenceFocused = event.focused;
      publishPresenceActivity();
    }),
    vscode.window.onDidChangeActiveTextEditor(() => {
      if (documentSync) publishPresenceActivity();
    }),
    vscode.window.onDidChangeTextEditorSelection(() => {
      if (documentSync) publishPresenceActivity();
    })
  );

  status.command = "collaborationPlatform.startSession";
  status.show();
  refresh();

  async function displayName() {
    const configured = vscode.workspace.getConfiguration("collaborationPlatform").get("displayName");
    if (configured && configured.trim().length >= 2) return configured.trim();
    return vscode.window.showInputBox({
      prompt: vscode.l10n.t("How should collaborators see your name?"),
      placeHolder: vscode.l10n.t("Your display name"),
      validateInput: value => value.trim().length < 2 ? vscode.l10n.t("Enter at least 2 characters.") : undefined
    });
  }

  async function saveSession(result, name) {
    try {
      await storeCredentials({
      accessToken: result.accessToken,
      refreshToken: result.refreshToken,
      operationId: randomUUID(),
      accessExpiresAt: result.accessExpiresAt,
      refreshExpiresAt: result.refreshExpiresAt,
      refreshAbsoluteExpiresAt: result.refreshAbsoluteExpiresAt
      });
    } catch (error) {
      await clearCredentials();
      throw error;
    }
    credentialFailureHandled = false;
    const session = {
      sessionId: result.sessionId,
      participantId: result.participantId,
      role: result.role,
      displayName: name,
      accessExpiresAt: result.accessExpiresAt,
      refreshExpiresAt: result.refreshExpiresAt,
      refreshAbsoluteExpiresAt: result.refreshAbsoluteExpiresAt
    };
    await context.globalState.update(SESSION_KEY, session);
    await startRealtime(session, result.accessToken);
    scheduleCredentialRefresh(session);
    refresh();
  }

  context.subscriptions.push(
    sessionsView, participantsView, status, output,
    { dispose: stopRealtime },
    vscode.commands.registerCommand("collaborationPlatform.startSession", async () => {
      try {
        const name = await displayName();
        if (!name) return;
        const result = await api("/v1/sessions", { method: "POST", body: JSON.stringify({ displayName: name }) });
        await saveSession(result, name);
        await vscode.env.clipboard.writeText(`${result.sessionId}:${result.inviteToken}`);
        const expiresAt = new Date(result.inviteExpiresAt).toLocaleString();
        void vscode.window.showInformationMessage(vscode.l10n.t("Session created. Invitation copied to clipboard. Expires: {0}", expiresAt));
      } catch (error) {
        void vscode.window.showErrorMessage(vscode.l10n.t("Could not start session: {0}", error.message));
      }
    }),
    vscode.commands.registerCommand("collaborationPlatform.requestTerminal", async () => {
      try {
        if (!terminalManager) throw new Error(vscode.l10n.t("Join a collaboration session first."));
        await terminalManager.requestTerminal();
      } catch (error) {
        void vscode.window.showErrorMessage(vscode.l10n.t("Could not request a shared terminal: {0}", error.message));
      }
    }),
    vscode.commands.registerCommand("collaborationPlatform.emergencyStopSharedTerminal", async () => {
      try {
        if (!terminalManager) throw new Error(vscode.l10n.t("Join a collaboration session first."));
        await terminalManager.emergencyStop();
        void vscode.window.showWarningMessage(vscode.l10n.t("Shared terminals were stopped. Start a new collaboration session to request terminal access again."));
      } catch (error) {
        void vscode.window.showErrorMessage(vscode.l10n.t("Could not stop shared terminals: {0}", error.message));
      }
    }),
    vscode.commands.registerCommand("collaborationPlatform.joinSession", async () => {
      try {
        const invitation = await vscode.window.showInputBox({
          prompt: vscode.l10n.t("Paste the invitation copied by the session owner"),
          placeHolder: vscode.l10n.t("session-id:invitation-token"),
          ignoreFocusOut: true
        });
        if (!invitation) return;
        const separator = invitation.indexOf(":");
        if (separator < 1 || separator === invitation.length - 1) {
          throw new Error(vscode.l10n.t("Invitation format is invalid. Ask the owner to copy the invitation again."));
        }
        const sessionId = invitation.slice(0, separator).trim();
        const inviteToken = invitation.slice(separator + 1).trim();
        const name = await displayName();
        if (!name) return;
        const result = await api(`/v1/sessions/${encodeURIComponent(sessionId)}/join`, {
          method: "POST", body: JSON.stringify({ displayName: name, inviteToken })
        });
        await saveSession(result, name);
        void vscode.window.showInformationMessage(vscode.l10n.t("You joined the session."));
      } catch (error) {
        const message = /Session or invitation not found/i.test(error.message)
          ? vscode.l10n.t("Invitation is invalid, expired, or revoked. Ask the owner to copy a new invitation.")
          : error.message;
        void vscode.window.showErrorMessage(vscode.l10n.t("Could not join session: {0}", message));
      }
    }),
    vscode.commands.registerCommand("collaborationPlatform.copyInvitation", async () => {
      try {
        const session = context.globalState.get(SESSION_KEY);
        const token = await getCurrentAccessToken();
        if (!session || !token) {
          void vscode.window.showInformationMessage(vscode.l10n.t("You are not in a session."));
          return;
        }
        if (session.role !== "owner") {
          void vscode.window.showWarningMessage(vscode.l10n.t("Only the session owner can manage its invitation."));
          return;
        }
        const invitation = await api(
          `/v1/sessions/${encodeURIComponent(session.sessionId)}/invitation/rotate`,
          { method: "POST", headers: { authorization: `Bearer ${token}` } }
        );
        await vscode.env.clipboard.writeText(`${session.sessionId}:${invitation.inviteToken}`);
        const expiresAt = new Date(invitation.inviteExpiresAt).toLocaleString();
        void vscode.window.showInformationMessage(vscode.l10n.t(
          "New invitation copied. Previous invitations are invalid. Expires: {0}", expiresAt
        ));
      } catch (error) {
        void vscode.window.showErrorMessage(vscode.l10n.t("Could not rotate invitation: {0}", error.message));
      }
    }),
    vscode.commands.registerCommand("collaborationPlatform.revokeInvitation", async () => {
      try {
        const session = context.globalState.get(SESSION_KEY);
        const token = await getCurrentAccessToken();
        if (!session || !token) {
          void vscode.window.showInformationMessage(vscode.l10n.t("You are not in a session."));
          return;
        }
        if (session.role !== "owner") {
          void vscode.window.showWarningMessage(vscode.l10n.t("Only the session owner can manage its invitation."));
          return;
        }
        const revokeLabel = vscode.l10n.t("Revoke invitation");
        const confirmation = await vscode.window.showWarningMessage(
          vscode.l10n.t("Revoke the current invitation? Existing participants will remain connected."),
          { modal: true },
          revokeLabel
        );
        if (confirmation !== revokeLabel) return;
        const result = await api(
          `/v1/sessions/${encodeURIComponent(session.sessionId)}/invitation`,
          { method: "DELETE", headers: { authorization: `Bearer ${token}` } }
        );
        void vscode.window.showInformationMessage(result.revoked
          ? vscode.l10n.t("Invitation revoked. Existing participants remain connected.")
          : vscode.l10n.t("There is no active invitation to revoke."));
      } catch (error) {
        void vscode.window.showErrorMessage(vscode.l10n.t("Could not revoke invitation: {0}", error.message));
      }
    }),
    vscode.commands.registerCommand("collaborationPlatform.enableWorkspaceSync", async () => {
      const session = context.globalState.get(SESSION_KEY);
      if (!session) {
        void vscode.window.showInformationMessage(vscode.l10n.t("Start or join a session before sharing workspace files."));
        return;
      }
      const shareWorkspaceFilesLabel = vscode.l10n.t("Share workspace files");
      const choice = await vscode.window.showWarningMessage(
        vscode.l10n.t("Share text from files opened inside this workspace with all participants in this session?"),
        { modal: true },
        shareWorkspaceFilesLabel
      );
      if (choice !== shareWorkspaceFilesLabel) return;
      await context.globalState.update(WORKSPACE_SYNC_CONSENT_KEY, { sessionId: session.sessionId, enabled: true });
      enableDocumentSync(session);
      void vscode.window.showInformationMessage(vscode.l10n.t("Workspace text sharing is enabled."));
    }),
    vscode.commands.registerCommand("collaborationPlatform.disableWorkspaceSync", async () => {
      const session = context.globalState.get(SESSION_KEY);
      if (!session) return;
      try {
        // Keep the local recovery journal durable before tearing down active documents.
        await documentSync?.flushRecovery();
      } catch (error) {
        void vscode.window.showErrorMessage(vscode.l10n.t("Could not save local recovery before disabling workspace sharing: {0}", error.message));
        return;
      }
      if (documentSync) documentSync.stop();
      documentSync = null;
      publishPresenceActivity();
      await context.globalState.update(WORKSPACE_SYNC_CONSENT_KEY, { sessionId: session.sessionId, enabled: false });
      void vscode.window.showInformationMessage(vscode.l10n.t("Workspace text sharing is disabled."));
    }),
    vscode.commands.registerCommand("collaborationPlatform.changeParticipantRole", async (selectedParticipant) => {
      const session = context.globalState.get(SESSION_KEY);
      const token = await getCurrentAccessToken();
      if (!session || !token) {
        void vscode.window.showInformationMessage(vscode.l10n.t("Join a session before managing participant roles."));
        return;
      }
      if (session.role !== "owner") {
        void vscode.window.showWarningMessage(vscode.l10n.t("Only the session owner can change participant roles."));
        return;
      }

      const target = selectedParticipant?.participantId
        ? participants.items.find((item) => item.participantId === selectedParticipant.participantId)
        : await vscode.window.showQuickPick(
          participants.items.filter((item) => !item.self).map((item) => ({
            label: item.displayName,
            description: localizedRole(item.role),
            participantId: item.participantId,
            role: item.role
          })),
          { placeHolder: vscode.l10n.t("Choose a participant whose role you want to change"), ignoreFocusOut: true }
        );
      if (!target || target.self || target.participantId === session.participantId) return;

      const roleChoice = await vscode.window.showQuickPick([
        { label: vscode.l10n.t("Editor"), description: vscode.l10n.t("Can edit shared documents"), role: "editor" },
        { label: vscode.l10n.t("Viewer"), description: vscode.l10n.t("Can read but cannot edit shared documents"), role: "viewer" }
      ], {
        placeHolder: vscode.l10n.t("Choose a role for {0}", target.displayName ?? target.label),
        ignoreFocusOut: true
      });
      if (!roleChoice || roleChoice.role === (target.role ?? target.participantRole)) return;

      const changeRoleLabel = vscode.l10n.t("Change role");
      const confirmation = await vscode.window.showWarningMessage(
        vscode.l10n.t("Change {0} from {1} to {2}?", target.displayName ?? target.label, localizedRole(target.role ?? target.participantRole), localizedRole(roleChoice.role)),
        { modal: true },
        changeRoleLabel
      );
      if (confirmation !== changeRoleLabel) return;

      try {
        const result = await api(
          `/v1/sessions/${encodeURIComponent(session.sessionId)}/participants/${encodeURIComponent(target.participantId)}`,
          {
            method: "PATCH",
            headers: { authorization: `Bearer ${token}` },
            body: JSON.stringify({ role: roleChoice.role })
          }
        );
        await reconcileSessionParticipants(result.session.participants);
        void vscode.window.showInformationMessage(
          vscode.l10n.t("{0} is now a {1}. The server checks the new permission on their next realtime operation.", target.displayName ?? target.label, localizedRole(roleChoice.role))
        );
      } catch (error) {
        void vscode.window.showErrorMessage(vscode.l10n.t("Could not change participant role: {0}", error.message));
      }
    }),
    vscode.commands.registerCommand("collaborationPlatform.exportRecovery", async () => {
      try {
        const choice = await vscode.window.showWarningMessage(
          vscode.l10n.t("Recovery exports contain unsent document contents and operation metadata. Store the file securely and share it only with trusted people."),
          { modal: true },
          vscode.l10n.t("Continue")
        );
        if (choice !== vscode.l10n.t("Continue")) return;
        let persistenceWarning = null;
        try {
          await documentSync?.flushRecovery();
        } catch (error) {
          persistenceWarning = error;
          output.appendLine("Recovery export is using the last durable journal because a newer local write failed: " + error.message);
        }
        const recoveryStore = new DocumentRecoveryStore({ storagePath: context.globalStorageUri.fsPath });
        const exported = await recoveryStore.exportAll();
        if (exported.journals.length === 0) {
          void vscode.window.showInformationMessage(vscode.l10n.t("No local recovery journals were found."));
          return;
        }
        const uri = await vscode.window.showSaveDialog({
          saveLabel: vscode.l10n.t("Export Recovery"),
          defaultUri: vscode.Uri.joinPath(context.globalStorageUri, `collaboration-recovery-${new Date().toISOString().replace(/[:.]/g, "-")}.json`),
          filters: { JSON: ["json"] }
        });
        if (!uri) return;
        await vscode.workspace.fs.writeFile(uri, Buffer.from(JSON.stringify(exported, null, 2), "utf8"));
        void vscode.window.showInformationMessage(persistenceWarning
          ? vscode.l10n.t("Exported recovery journals, but the latest edits may be missing because local persistence failed: {0}", persistenceWarning.message)
          : vscode.l10n.t("Exported {0} recovery journals.", exported.journals.length));
      } catch (error) {
        void vscode.window.showErrorMessage(vscode.l10n.t("Could not export local recovery journals: {0}", error.message));
      }
    }),
    vscode.commands.registerCommand("collaborationPlatform.importRecovery", async () => {
      try {
        const session = context.globalState.get(SESSION_KEY);
        if (!session?.sessionId) {
          void vscode.window.showWarningMessage(vscode.l10n.t("Join the original collaboration session before importing its recovery journal."));
          return;
        }
        const pendingLeave = context.globalState.get(LEAVE_RECOVERY_KEY);
        if (pendingLeave?.sessionId === session.sessionId) {
          void vscode.window.showWarningMessage(vscode.l10n.t("This session has already ended. Its imported recovery edits cannot be replayed to the server."));
          return;
        }
        const files = await vscode.window.showOpenDialog({
          canSelectMany: false,
          openLabel: vscode.l10n.t("Select Recovery Archive"),
          filters: { JSON: ["json"] }
        });
        if (!files?.length) return;
        const archiveStat = await vscode.workspace.fs.stat(files[0]);
        if (archiveStat.size > 90 * 1024 * 1024) {
          throw new Error(vscode.l10n.t("The recovery archive exceeds the 90 MiB import safety limit."));
        }
        let archive;
        try {
          archive = JSON.parse(Buffer.from(await vscode.workspace.fs.readFile(files[0])).toString("utf8"));
        } catch {
          throw new Error(vscode.l10n.t("The selected recovery archive is not valid JSON."));
        }
        if (!archive || archive.schemaVersion !== 1 || !Array.isArray(archive.journals)) {
          throw new Error(vscode.l10n.t("The selected recovery archive has an unsupported format."));
        }
        const candidates = archive.journals.filter((journal) =>
          journal?.sessionId === session.sessionId && typeof journal.documentId === "string"
        );
        if (candidates.length === 0) {
          throw new Error(vscode.l10n.t("The archive does not contain recovery data for the current session."));
        }
        const selected = await vscode.window.showQuickPick(
          candidates.map((journal) => ({
            label: journal.documentId,
            description: vscode.l10n.t("{0} pending operations", Array.isArray(journal.operations) ? journal.operations.length : 0),
            detail: journal.updatedAt ?? ""
          })),
          { placeHolder: vscode.l10n.t("Choose the document journal to import") }
        );
        if (!selected) return;
        if (documentSync?.entries?.has(selected.label)) {
          throw new Error(vscode.l10n.t("Close the selected shared document before importing its recovery journal."));
        }
        const confirm = await vscode.window.showWarningMessage(
          vscode.l10n.t("Import pending edits for document {0} into the current session? Existing local recovery data will never be overwritten.", selected.label),
          { modal: true },
          vscode.l10n.t("Import Recovery")
        );
        if (confirm !== vscode.l10n.t("Import Recovery")) return;
        const recoveryStore = new DocumentRecoveryStore({ storagePath: context.globalStorageUri.fsPath });
        const result = await recoveryStore.importJournal(archive, session.sessionId, selected.label);
        const reload = await vscode.window.showInformationMessage(
          vscode.l10n.t("Imported {0} pending operations. Reload the VS Code window to apply the recovered edits.", result.importedOperations),
          vscode.l10n.t("Reload Window")
        );
        if (reload === vscode.l10n.t("Reload Window")) {
          await vscode.commands.executeCommand("workbench.action.reloadWindow");
        }
      } catch (error) {
        void vscode.window.showErrorMessage(vscode.l10n.t("Could not import local recovery journal: {0}", error.message));
      }
    }),
    vscode.commands.registerCommand("collaborationPlatform.leaveSession", async () => {
      const session = context.globalState.get(SESSION_KEY);
      const pendingLeave = context.globalState.get(LEAVE_RECOVERY_KEY);
      const recoveryOnly = pendingLeave?.sessionId === session?.sessionId;
      const token = recoveryOnly ? null : await getCurrentAccessToken();
      if (!session || (!token && !recoveryOnly)) {
        void vscode.window.showInformationMessage(vscode.l10n.t("You are not in a session."));
        return;
      }
      try {
        if (pendingLeave?.sessionId === session.sessionId) {
          // The server already revoked membership in a previous attempt. Keep
          // unacknowledged edits available for export before local cleanup.
          await documentSync?.flushRecovery();
          const pendingOperations = await countSessionRecoveryOperations(session.sessionId);
          if (pendingOperations > 0) {
            const exportLabel = vscode.l10n.t("Export Recovery");
            const finishLabel = vscode.l10n.t("Finish Cleanup");
            const choice = await vscode.window.showWarningMessage(
              vscode.l10n.t("The server session has ended. {0} unacknowledged operations remain in local recovery and cannot be sent to this session. Export them before finishing cleanup; the journal will remain on this device.", pendingOperations),
              { modal: true }, exportLabel, finishLabel
            );
            if (choice === exportLabel) {
              await vscode.commands.executeCommand("collaborationPlatform.exportRecovery");
              return;
            }
            if (choice !== finishLabel) return;
          }
          stopRealtime();
          await clearCredentials();
          await context.globalState.update(SESSION_KEY, undefined);
          await context.globalState.update(WORKSPACE_SYNC_CONSENT_KEY, undefined);
          await context.globalState.update(LEAVE_RECOVERY_KEY, undefined);
          refresh();
          void vscode.window.showInformationMessage(pendingOperations > 0
            ? vscode.l10n.t("Session cleanup is complete. {0} unacknowledged operations remain in local recovery; use Export Recovery to preserve an external copy.", pendingOperations)
            : vscode.l10n.t("Local recovery is saved and session cleanup is complete."));
          return;
        }

        // Try to commit every active pending operation before revoking access.
        const pendingOperations = documentSync
          ? await documentSync.flushPendingAndVerify()
          : await countSessionRecoveryOperations(session.sessionId);
        if (pendingOperations > 0) {
          const exportLabel = vscode.l10n.t("Export Recovery");
          const leaveLabel = vscode.l10n.t("Leave Anyway");
          const choice = await vscode.window.showWarningMessage(
            vscode.l10n.t("{0} document operations have not been acknowledged by the server. Reconnect/reopen documents and wait for synchronization, or export the local recovery journal before leaving. Leaving anyway keeps the journal on this device but the edits will not be sent to the ended session.", pendingOperations),
            { modal: true }, exportLabel, leaveLabel
          );
          if (choice === exportLabel) {
            await vscode.commands.executeCommand("collaborationPlatform.exportRecovery");
            return;
          }
          if (choice !== leaveLabel) return;
        }
        await api(`/v1/sessions/${encodeURIComponent(session.sessionId)}/participants/me`, {
          method: "DELETE", headers: { authorization: `Bearer ${token}` }
        });
        // Capture edits made while the leave request was in flight.
        try {
          await documentSync?.flushRecovery();
          const remainingOperations = await countSessionRecoveryOperations(session.sessionId);
          if (remainingOperations > 0) {
            throw new Error(vscode.l10n.t("{0} operations were edited while leaving and remain unacknowledged in local recovery.", remainingOperations));
          }
        } catch (error) {
          let markerError = null;
          try {
            await context.globalState.update(LEAVE_RECOVERY_KEY, {
              sessionId: session.sessionId,
              recordedAt: new Date().toISOString()
            });
          } catch (storageError) {
            markerError = storageError;
          } finally {
            // Even if VS Code cannot persist the recovery marker, the server has
            // already revoked membership. Always stop the socket and preserve
            // the local journal manager to prevent further remote sends.
            stopRealtime({ preserveDocumentSync: true });
          }
          const markerWarning = markerError
            ? " The recovery-state marker could not be saved (" + markerError.message + "). Keep this VS Code window open and export local recovery immediately; automatic offline recovery after restart cannot be guaranteed."
            : " The recovery-state marker was saved; unacknowledged edits remain in the local recovery journal. Export them before finishing cleanup.";
          throw new Error("The server accepted your departure, but local recovery needs attention. " + markerWarning + " Run Leave Session again to export recovery or finish local cleanup. " + error.message);
        }
        stopRealtime();
        await clearCredentials();
        await context.globalState.update(SESSION_KEY, undefined);
        await context.globalState.update(WORKSPACE_SYNC_CONSENT_KEY, undefined);
        refresh();
        void vscode.window.showInformationMessage(vscode.l10n.t("You left the session."));
      } catch (error) {
        void vscode.window.showErrorMessage(vscode.l10n.t("Could not leave session: {0}", error.message));
      }
    }),
    vscode.commands.registerCommand("collaborationPlatform.refresh", async () => {
      try {
        await api("/health");
        const session = context.globalState.get(SESSION_KEY);
        const token = await getCurrentAccessToken();
        if (session && token) {
          const result = await api(`/v1/sessions/${encodeURIComponent(session.sessionId)}`, {
            headers: { authorization: `Bearer ${token}` }
          });
          await reconcileSessionParticipants(result.session.participants);
        }
        void vscode.window.showInformationMessage(vscode.l10n.t("Collaboration server and participant permissions are up to date."));
      } catch (error) {
        void vscode.window.showErrorMessage(vscode.l10n.t("Could not refresh collaboration state: {0}", error.message));
      }
      refresh();
    }),
    vscode.commands.registerCommand("collaborationPlatform.openSettings", () => {
      void vscode.commands.executeCommand("workbench.action.openSettings", "collaborationPlatform");
    })
  );

  deactivateExtension = async () => {
    let persistenceError = null;
    try {
      // VS Code awaits the Promise returned by deactivate(). Drain the local
      // recovery journal before tearing down realtime and document resources.
      await documentSync?.flushRecovery();
    } catch (error) {
      persistenceError = error;
      output.appendLine("Extension is shutting down with local recovery persistence still pending: " + error.message);
    } finally {
      stopRealtime({ preserveDocumentSync: Boolean(persistenceError) });
    }
    if (persistenceError) throw persistenceError;
  };

  void (async () => {
    let session = context.globalState.get(SESSION_KEY);
    const pendingLeave = context.globalState.get(LEAVE_RECOVERY_KEY);
    if (session && pendingLeave?.sessionId === session.sessionId) {
      const consent = context.globalState.get(WORKSPACE_SYNC_CONSENT_KEY);
      if (consent?.sessionId === session.sessionId && consent.enabled) enableDocumentSync(session);
      setConnectionState("offline");
      return;
    }
    let credentials = await readCredentials();
    if (session && credentials?.accessToken && credentials.refreshToken) {
      const expiresAt = Date.parse(credentials.accessExpiresAt ?? session.accessExpiresAt);
      if (Number.isFinite(expiresAt) && expiresAt <= Date.now() + 30_000) {
        try {
          credentials = await refreshCredentials(credentials.accessExpiresAt);
          session = context.globalState.get(SESSION_KEY);
        } catch (error) {
          await handleCredentialFailure(error);
          return;
        }
      }
      if (session && credentials?.accessToken) {
        await startRealtime(session, credentials.accessToken);
        scheduleCredentialRefresh(session);
      }
    } else if (session) {
      await handleCredentialFailure(new Error("Stored session has no refresh credential."));
    }
  })();
}

let deactivateExtension = async () => {};

function deactivate() {
  return deactivateExtension();
}
module.exports = { activate, deactivate };
