const vscode = require("vscode");
const WebSocket = require("ws");
const { randomUUID } = require("node:crypto");
const { DocumentSyncController } = require("./document-sync");
const { DocumentTransferReceiver } = require("./document-transfer-receiver");

const TOKEN_KEY = "collaborationPlatform.accessToken";
const SESSION_KEY = "collaborationPlatform.session";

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
  constructor({ session, token, onState, onParticipants, onDocumentTransfer, onDocumentMessage }) {
    this.session = session;
    this.token = token;
    this.onState = onState;
    this.onParticipants = onParticipants;
    this.onDocumentTransfer = onDocumentTransfer;
    this.onDocumentMessage = onDocumentMessage;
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
    this.transferReceiver = new DocumentTransferReceiver();

    socket.on("open", () => {
      this.retry = 0;
      this.onState("connected");
    });
    socket.on("message", (raw) => {
      let event;
      try { event = JSON.parse(raw.toString()); } catch { return; }
      try {
        if (event.type === "document.transfer.start") {
          this.transferReceiver.start(event.payload);
          return;
        }
        if (event.type === "document.transfer.chunk") {
          this.transferReceiver.addChunk(event.payload);
          return;
        }
        if (event.type === "document.transfer.complete") {
          const bytes = this.transferReceiver.complete(event.payload);
          this.onDocumentTransfer?.({ documentId: event.payload.documentId, bytes });
          return;
        }
        if (event.type === "document.transfer.abort") {
          this.transferReceiver.abort(event.payload);
          return;
        }
      } catch (error) {
        console.error("[Collaboration] Rejected document transfer:", error.message);
        return;
      }
      if (event.type === "document.sync.response" || event.type === "document.update") {
        this.onDocumentMessage?.(event);
        return;
      }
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
      }
    });
    socket.on("error", () => {});
    socket.on("close", () => {
      this.transferReceiver?.close();
      this.transferReceiver = null;
      if (this.stopped) return;
      this.onState("reconnecting");
      const delay = Math.min(1000 * (2 ** this.retry), 30_000);
      this.retry += 1;
      this.timer = setTimeout(() => this.connect(), delay);
    });
  }

  async waitForCapacity(socket) {
    const deadline = Date.now() + 30_000;
    while (socket.readyState === WebSocket.OPEN && socket.bufferedAmount > 256 * 1024) {
      if (Date.now() >= deadline) {
        socket.close(1013, "Realtime client send queue timed out.");
        return false;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return socket.readyState === WebSocket.OPEN;
  }

  async send(type, payload) {
    const socket = this.socket;
    if (!socket || !await this.waitForCapacity(socket)) return false;
    const envelope = {
      protocolVersion: 1,
      messageId: randomUUID(),
      sessionId: this.session.sessionId,
      senderId: this.session.participantId,
      sentAt: new Date().toISOString(),
      type,
      payload
    };
    return new Promise((resolve) => {
      socket.send(JSON.stringify(envelope), (error) => resolve(!error));
    });
  }

  publishParticipants() { this.onParticipants([...this.participants.values()]); }

  stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.transferReceiver?.close();
    this.transferReceiver = null;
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
      item.description = participant.state ?? "active";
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
  let realtime = null;
  let documentSync = null;
  let connectionState = "offline";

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
    if (realtime) realtime.stop();
    realtime = null;
    documentSync?.dispose();
    documentSync = null;
    participants.setParticipants([]);
    setConnectionState("offline");
  }

  function startRealtime(session, token) {
    stopRealtime();
    realtime = new RealtimeConnection({
      session, token,
      onState: (state) => {
        setConnectionState(state);
        documentSync?.setConnected(state === "connected");
      },
      onParticipants: (items) => participants.setParticipants(items),
      onDocumentMessage: (message) => documentSync?.handleMessage(message),
      onDocumentTransfer: ({ documentId, bytes }) => documentSync?.handleTransfer(documentId, bytes)
    });
    documentSync = new DocumentSyncController({
      vscode,
      sessionId: session.sessionId,
      participantId: session.participantId,
      role: session.role,
      send: (type, payload) => realtime?.send(type, payload) ?? Promise.resolve(false),
      onError: (error) => console.error("[Collaboration] Document sync error:", error.message)
    });
    for (const document of vscode.workspace.textDocuments) documentSync.open(document);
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
    startRealtime(session, result.accessToken);
    refresh();
  }

  context.subscriptions.push(
    sessionsView, participantsView, status,
    vscode.workspace.onDidOpenTextDocument((document) => documentSync?.open(document)),
    vscode.workspace.onDidChangeTextDocument((event) => documentSync?.onDocumentChanged(event)),
    vscode.workspace.onDidCloseTextDocument((document) => documentSync?.close(document)),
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
    if (session && token) startRealtime(session, token);
  })();
}

function deactivate() {}
module.exports = { activate, deactivate };
