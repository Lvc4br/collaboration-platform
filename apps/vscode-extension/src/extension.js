const vscode = require("vscode");
const WebSocket = require("ws");
const { createHash, randomUUID } = require("node:crypto");
const { DocumentSyncManager } = require("./document-sync");
const { DocumentTransferReceiver } = require("./document-transfer");

const TOKEN_KEY = "collaborationPlatform.accessToken";
const SESSION_KEY = "collaborationPlatform.session";
const WORKSPACE_SYNC_CONSENT_KEY = "collaborationPlatform.workspaceSyncConsent";

function serverUrl() {
  return vscode.workspace.getConfiguration("collaborationPlatform").get("serverUrl", "http://127.0.0.1:4317").replace(/\/$/, "");
}

async function api(path, options = {}) {
  const response = await fetch(`${serverUrl()}${path}`, {
    ...options,
    headers: { "content-type": "application/json", ...(options.headers || {}) }
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `Server returned HTTP ${response.status}`);
  return body;
}

class RealtimeConnection {
  constructor({ session, token, onState, onParticipants, onDocumentMessage, onDocumentTransfer, onTransferError, getPresenceState }) {
    this.session = session;
    this.token = token;
    this.onState = onState;
    this.onParticipants = onParticipants;
    this.onDocumentMessage = onDocumentMessage;
    this.onDocumentTransfer = onDocumentTransfer;
    this.onTransferError = onTransferError;
    this.getPresenceState = getPresenceState;
    this.transferReceiver = new DocumentTransferReceiver();
    this.sendQueue = Promise.resolve();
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
      this.retry = 0;
      this.onState("connected");
    });
    socket.on("message", (raw) => {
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
        const initialPresence = this.getPresenceState?.();
        if (initialPresence) this.sendMessage("presence.update", initialPresence);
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
          const updated = { ...participant, state: event.payload.state };
          if (event.payload.cursor) updated.cursor = event.payload.cursor;
          else delete updated.cursor;
          this.participants.set(event.senderId, updated);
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
      } else if (event.type.startsWith("document.") || event.type === "protocol.error") {
        try {
          const result = this.onDocumentMessage?.(event);
          result?.catch?.((error) => this.onTransferError?.(error));
        } catch (error) { this.onTransferError?.(error); }
      }
    });
    socket.on("error", () => {});
    socket.on("close", () => {
      this.transferReceiver.close();
      if (this.stopped) return;
      this.onState("reconnecting");
      const delay = Math.min(1000 * (2 ** this.retry), 30_000);
      this.retry += 1;
      this.timer = setTimeout(() => this.connect(), delay);
    });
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

  sendDocumentUpdate(documentId, update, clientSequence) {
    const operation = this.sendQueue.then(() => this.sendDocumentUpdateInternal(documentId, update, clientSequence));
    this.sendQueue = operation.catch(() => false);
    return operation;
  }

  async sendDocumentUpdateInternal(documentId, update, clientSequence) {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    const bytes = Buffer.from(update);
    if (bytes.byteLength < 1 || bytes.byteLength > 16 * 1024 * 1024) return false;
    if (bytes.byteLength <= 64 * 1024) {
      return this.sendMessageAsync("document.update", { documentId, updateBase64: bytes.toString("base64"), clientSequence }, socket);
    }
    const transferId = randomUUID();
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
    return this.sendMessageAsync("document.transfer.complete", { documentId, transferId }, socket);
  }
  publishParticipants() { this.onParticipants([...this.participants.values()]); }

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
    this._onDidChangeTreeData = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._onDidChangeTreeData.event;
  }
  refresh() { this._onDidChangeTreeData.fire(); }
  getTreeItem(element) { return element; }
  getChildren() {
    const session = this.context.globalState.get(SESSION_KEY);
    if (!session) return [new vscode.TreeItem("No active session", vscode.TreeItemCollapsibleState.None)];
    return [
      new vscode.TreeItem(`Session ${session.sessionId.slice(0, 8)}`, vscode.TreeItemCollapsibleState.None),
      new vscode.TreeItem(`Your role: ${session.role}`, vscode.TreeItemCollapsibleState.None),
      new vscode.TreeItem(`Connected as: ${session.displayName}`, vscode.TreeItemCollapsibleState.None)
    ];
  }
}

class ParticipantsProvider {
  constructor() {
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
    if (this.items.length === 0) return [new vscode.TreeItem("No online participants")];
    return this.items.map((participant) => {
      const role = participant.self ? `${participant.role} · you` : participant.role;
      const item = new vscode.TreeItem(`${participant.displayName} · ${role}`);
      const state = participant.state ?? "active";
      item.description = participant.cursor
        ? `${state} · L${participant.cursor.line + 1}:C${participant.cursor.character + 1}`
        : state;
      if (participant.cursor) {
        item.tooltip = `${participant.cursor.documentUri} · line ${participant.cursor.line + 1}, column ${participant.cursor.character + 1}`;
      }
      item.contextValue = "collaborationParticipant";
      return item;
    });
  }
}

function activate(context) {
  const sessions = new SessionsProvider(context);
  const participants = new ParticipantsProvider();
  const sessionsView = vscode.window.createTreeView("collaborationPlatform.sessions", { treeDataProvider: sessions });
  const participantsView = vscode.window.createTreeView("collaborationPlatform.participants", { treeDataProvider: participants });
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  const output = vscode.window.createOutputChannel("Collaboration Platform");
  let realtime = null;
  let documentSync = null;
  let connectionState = "offline";
  let presenceUpdateTimer = null;

  const getPresenceState = () => {
    const editor = vscode.window.activeTextEditor;
    const focused = vscode.window.state.focused;
    const state = focused ? (editor ? "focused" : "active") : "idle";
    if (!editor) return { state };
    const position = editor.selection.active;
    const workspaceFolder = vscode.workspace.getWorkspaceFolder(editor.document.uri);
    const documentUri = workspaceFolder
      ? vscode.workspace.asRelativePath(editor.document.uri, false)
      : editor.document.uri.path.split("/").pop();
    if (!documentUri || documentUri.length > 2048) return { state };
    return {
      state,
      cursor: {
        documentUri,
        line: position.line,
        character: position.character
      }
    };
  };

  const schedulePresenceUpdate = () => {
    if (presenceUpdateTimer) clearTimeout(presenceUpdateTimer);
    presenceUpdateTimer = setTimeout(() => {
      presenceUpdateTimer = null;
      const state = getPresenceState();
      realtime?.sendMessage("presence.update", state);
    }, 750);
  };

  context.subscriptions.push(
    vscode.window.onDidChangeWindowState(schedulePresenceUpdate),
    vscode.window.onDidChangeActiveTextEditor(schedulePresenceUpdate),
    vscode.window.onDidChangeTextEditorSelection(schedulePresenceUpdate),
    new vscode.Disposable(() => {
      if (presenceUpdateTimer) clearTimeout(presenceUpdateTimer);
      presenceUpdateTimer = null;
    })
  );

  const refresh = () => {
    const active = Boolean(context.globalState.get(SESSION_KEY));
    const labels = {
      connecting: "Connecting",
      connected: "Connected",
      reconnecting: "Reconnecting",
      offline: "Offline"
    };
    status.text = `$(radio-tower) Collaboration: ${active ? labels[connectionState] : "Offline"}`;
    status.tooltip = active ? `Collaboration session · ${connectionState}` : "No active collaboration session";
    sessions.refresh();
  };

  function setConnectionState(state) {
    connectionState = state;
    refresh();
  }

  function stopRealtime() {
    if (presenceUpdateTimer) clearTimeout(presenceUpdateTimer);
    presenceUpdateTimer = null;
    if (documentSync) documentSync.stop();
    documentSync = null;
    if (realtime) realtime.stop();
    realtime = null;
    participants.setParticipants([]);
    setConnectionState("offline");
  }

  function enableDocumentSync(session) {
    if (documentSync) return;
    documentSync = new DocumentSyncManager({
      vscode, session,
      sendMessage: (type, payload) => realtime?.sendMessage(type, payload) ?? false,
      sendDocumentUpdate: (documentId, update, sequence) =>
        realtime?.sendDocumentUpdate(documentId, update, sequence) ?? Promise.resolve(false),
      output
    });
    documentSync.start();
    if (connectionState === "connected") documentSync.openAll();
  }

  async function startRealtime(session, token) {
    stopRealtime();
    let consent = context.globalState.get(WORKSPACE_SYNC_CONSENT_KEY);
    if (!consent || consent.sessionId !== session.sessionId) {
      const choice = await vscode.window.showWarningMessage(
        "Share text from files opened inside this workspace with participants in this collaboration session?",
        { modal: true },
        "Share workspace files"
      );
      consent = { sessionId: session.sessionId, enabled: choice === "Share workspace files" };
      await context.globalState.update(WORKSPACE_SYNC_CONSENT_KEY, consent);
    }
    realtime = new RealtimeConnection({
      session, token,
      onState: (state) => {
        setConnectionState(state);
        if (state === "connected") documentSync?.openAll();
      },
      onParticipants: (items) => {
        participants.setParticipants(items);
        documentSync?.setParticipants(items);
      },
      onDocumentMessage: (event) => documentSync?.handleMessage(event),
      onDocumentTransfer: (transfer) => documentSync?.handleTransfer(transfer),
      onTransferError: (error) => output.appendLine("Realtime document error: " + error.message),
      getPresenceState
    });
    if (consent.enabled) enableDocumentSync(session);
    realtime.start();
  }

  status.command = "collaborationPlatform.startSession";
  status.show();
  refresh();

  async function displayName() {
    const configured = vscode.workspace.getConfiguration("collaborationPlatform").get("displayName");
    if (configured && configured.trim().length >= 2) return configured.trim();
    return vscode.window.showInputBox({
      prompt: "How should collaborators see your name?",
      placeHolder: "Your display name",
      validateInput: value => value.trim().length < 2 ? "Enter at least 2 characters." : undefined
    });
  }

  async function saveSession(result, name) {
    await context.secrets.store(TOKEN_KEY, result.accessToken);
    const session = {
      sessionId: result.sessionId,
      participantId: result.participantId,
      role: result.role,
      displayName: name
    };
    await context.globalState.update(SESSION_KEY, session);
    await startRealtime(session, result.accessToken);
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
        void vscode.window.showInformationMessage("Session created. Invitation copied to clipboard.");
      } catch (error) {
        void vscode.window.showErrorMessage(`Could not start session: ${error.message}`);
      }
    }),
    vscode.commands.registerCommand("collaborationPlatform.joinSession", async () => {
      try {
        const invitation = await vscode.window.showInputBox({
          prompt: "Paste the invitation copied by the session owner",
          placeHolder: "session-id:invitation-token",
          ignoreFocusOut: true
        });
        if (!invitation) return;
        const separator = invitation.indexOf(":");
        if (separator < 1 || separator === invitation.length - 1) {
          throw new Error("Invitation format is invalid. Ask the owner to copy the invitation again.");
        }
        const sessionId = invitation.slice(0, separator).trim();
        const inviteToken = invitation.slice(separator + 1).trim();
        const name = await displayName();
        if (!name) return;
        const result = await api(`/v1/sessions/${encodeURIComponent(sessionId)}/join`, {
          method: "POST", body: JSON.stringify({ displayName: name, inviteToken })
        });
        await saveSession(result, name);
        void vscode.window.showInformationMessage("You joined the session.");
      } catch (error) {
        void vscode.window.showErrorMessage(`Could not join session: ${error.message}`);
      }
    }),
    vscode.commands.registerCommand("collaborationPlatform.enableWorkspaceSync", async () => {
      const session = context.globalState.get(SESSION_KEY);
      if (!session) {
        void vscode.window.showInformationMessage("Start or join a session before sharing workspace files.");
        return;
      }
      const choice = await vscode.window.showWarningMessage(
        "Share text from files opened inside this workspace with all participants in this session?",
        { modal: true },
        "Share workspace files"
      );
      if (choice !== "Share workspace files") return;
      await context.globalState.update(WORKSPACE_SYNC_CONSENT_KEY, { sessionId: session.sessionId, enabled: true });
      enableDocumentSync(session);
      void vscode.window.showInformationMessage("Workspace text sharing is enabled.");
    }),
    vscode.commands.registerCommand("collaborationPlatform.disableWorkspaceSync", async () => {
      const session = context.globalState.get(SESSION_KEY);
      if (!session) return;
      if (documentSync) documentSync.stop();
      documentSync = null;
      await context.globalState.update(WORKSPACE_SYNC_CONSENT_KEY, { sessionId: session.sessionId, enabled: false });
      void vscode.window.showInformationMessage("Workspace text sharing is disabled.");
    }),
    vscode.commands.registerCommand("collaborationPlatform.leaveSession", async () => {
      const session = context.globalState.get(SESSION_KEY);
      const token = await context.secrets.get(TOKEN_KEY);
      if (!session || !token) {
        void vscode.window.showInformationMessage("You are not in a session.");
        return;
      }
      try {
        await api(`/v1/sessions/${encodeURIComponent(session.sessionId)}/participants/me`, {
          method: "DELETE", headers: { authorization: `Bearer ${token}` }
        });
        stopRealtime();
        await context.secrets.delete(TOKEN_KEY);
        await context.globalState.update(SESSION_KEY, undefined);
        await context.globalState.update(WORKSPACE_SYNC_CONSENT_KEY, undefined);
        refresh();
        void vscode.window.showInformationMessage("You left the session.");
      } catch (error) {
        void vscode.window.showErrorMessage(`Could not leave session: ${error.message}`);
      }
    }),
    vscode.commands.registerCommand("collaborationPlatform.refresh", async () => {
      try {
        await api("/health");
        void vscode.window.showInformationMessage("Collaboration server is reachable.");
      } catch (error) {
        void vscode.window.showErrorMessage(`Server unavailable: ${error.message}`);
      }
      refresh();
    }),
    vscode.commands.registerCommand("collaborationPlatform.openSettings", () => {
      void vscode.commands.executeCommand("workbench.action.openSettings", "collaborationPlatform");
    })
  );

  void (async () => {
    const session = context.globalState.get(SESSION_KEY);
    const token = await context.secrets.get(TOKEN_KEY);
    if (session && token) await startRealtime(session, token);
  })();
}

function deactivate() {}
module.exports = { activate, deactivate };
