const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { realpathSync } = require("node:fs");

const MAX_TERMINAL_INPUT_CHUNK_BYTES = 3 * 1024;
const TERMINAL_TTL_MS = 15 * 60 * 1000;

class SharedTerminalManager {
  constructor({ vscode, session, realtime, output }) {
    this.vscode = vscode;
    this.session = session;
    this.realtime = realtime;
    this.output = output;
    this.agent = null;
    this.authority = null;
    this.broker = null;
    this.workspaceDirectory = null;
    this.activeHostTerminals = new Map();
    this.remoteTerminals = new Map();
    this.pendingRequests = new Set();
    this.outstandingRequests = new Map();
    this.stopped = false;
    this.startPromise = null;
  }

  async start() {
    if (this.session.role !== "owner" || this.stopped) return false;
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.#startLocalAgent();
    try { return await this.startPromise; }
    finally { this.startPromise = null; }
  }

  async #startLocalAgent() {
    const workspace = this.vscode.workspace.workspaceFolders?.[0];
    if (!workspace) {
      this.output.appendLine("Shared terminal is unavailable: open a workspace folder first.");
      return false;
    }
    try {
      this.workspaceDirectory = realpathSync(workspace.uri.fsPath);
      const [{ LocalAgentClient }, { LocalCapabilityBroker }, { LocalCapabilityAuthority }] = await Promise.all([
        import("./local-agent-client.mjs"),
        import("./local-capability-broker.mjs"),
        import("./local-capability-authority.mjs")
      ]);
      this.agent = new LocalAgentClient({
        agentPath: path.join(__dirname, "../agent/agent.mjs")
      });
      await this.agent.start({
        sessionId: this.session.sessionId,
        hostParticipantId: this.session.participantId
      });
      this.authority = new LocalCapabilityAuthority({
        sessionId: this.session.sessionId,
        hostParticipantId: this.session.participantId,
        resolveParticipantRole: (participantId) => this.realtime.getParticipantRole(participantId),
        promptForConsent: async (request) => {
          const participant = this.realtime.getParticipant(request.requesterParticipantId);
          const displayName = participant?.displayName ?? request.requesterParticipantId;
          const approve = this.vscode.l10n.t("Approve shared terminal");
          const choice = await this.vscode.window.showWarningMessage(
            this.vscode.l10n.t(
              "{0} requests an interactive shell on this computer. It starts in {1}, but commands run with your OS account's permissions and can access other files outside that folder. Approve only if you trust this participant.",
              displayName, this.workspaceDirectory
            ),
            { modal: true },
            approve
          );
          return choice === approve;
        }
      });
      this.broker = new LocalCapabilityBroker({
        authority: this.authority,
        agent: this.agent,
        hostParticipantId: this.session.participantId
      });
      this.broker.on("stopped", ({ reasonCode } = {}) => {
        for (const [terminalId, active] of this.activeHostTerminals) {
          this.#disposeHostTerminal(active.hostTerminalState);
          this.realtime.sendMessage("terminal.close", {
            terminalId,
            grantId: active.grantId,
            recipientParticipantId: active.participantId,
            reasonCode: "revoked"
          });
        }
        this.activeHostTerminals.clear();
        this.output.appendLine("Shared terminal broker stopped: " + (reasonCode ?? "unknown"));
      });
      this.broker.on("terminalOutput", (event) => {
        const active = this.activeHostTerminals.get(event.terminalId);
        if (!active || active.grantId !== event.grantId ||
            active.participantId !== event.recipientParticipantId) return;
        const hostTerminal = active.hostTerminalState;
        if (hostTerminal && !hostTerminal.closed) {
          hostTerminal.writeEmitter.fire(Buffer.from(event.dataBase64, "base64").toString("utf8"));
        }
        const delivered = this.realtime.sendMessage("terminal.output", {
          terminalId: event.terminalId,
          recipientParticipantId: event.recipientParticipantId,
          sequence: event.sequence,
          dataBase64: event.dataBase64
        });
        if (!delivered) {
          void this.#closeHostTerminal(event.terminalId, "revoked");
        }
      });
      this.broker.on("terminalExit", (event) => {
        const active = this.activeHostTerminals.get(event.terminalId);
        if (!active || active.grantId !== event.grantId) return;
        this.realtime.sendMessage("terminal.exit", {
          terminalId: event.terminalId,
          recipientParticipantId: event.recipientParticipantId,
          ...(event.exitCode === undefined ? {} : { exitCode: event.exitCode }),
          ...(event.signal === undefined ? {} : { signal: event.signal })
        });
        this.activeHostTerminals.delete(event.terminalId);
        this.#disposeHostTerminal(active.hostTerminalState);
        void this.broker.revokeGrant(event.grantId).catch((error) =>
          this.output.appendLine("Could not revoke exited terminal grant: " + error.message)
        );
      });
      this.broker.on("terminalError", (event) => {
        this.output.appendLine("Shared terminal process error: " + event.reasonCode);
      });
      this.output.appendLine("Local shared-terminal agent started for the active owner session.");
      return true;
    } catch (error) {
      this.output.appendLine("Could not start local shared-terminal agent: " + error.message);
      this.agent?.forceTerminate();
      this.agent = null;
      this.authority = null;
      this.broker = null;
      return false;
    }
  }

  async requestTerminal() {
    if (this.stopped || this.session.role !== "editor") {
      throw new Error(this.vscode.l10n.t("Only an active editor can request a shared terminal."));
    }
    const requestId = randomUUID();
    const sent = this.realtime.sendMessage("terminal.request", {
      requestId,
      requestedActions: ["input", "readOutput"],
      requestedTtlMs: TERMINAL_TTL_MS
    });
    if (!sent) throw new Error(this.vscode.l10n.t("The collaboration connection is not ready."));
    const timeout = setTimeout(() => {
      if (!this.outstandingRequests.delete(requestId)) return;
      void this.vscode.window.showWarningMessage(
        this.vscode.l10n.t("The shared terminal request expired without a response.")
      );
    }, 30_000);
    this.outstandingRequests.set(requestId, timeout);
    void this.vscode.window.showInformationMessage(
      this.vscode.l10n.t("Terminal request sent to the session owner.")
    );
  }

  async handleMessage(event) {
    if (this.stopped || !event || typeof event.type !== "string") return;
    if (this.session.role === "owner") {
      if (event.type === "terminal.request") return this.#handleRequest(event);
      if (event.type === "terminal.input") return this.#handleInput(event);
      if (event.type === "terminal.close") return this.#handleRemoteClose(event);
      if (event.type === "terminal.resize") {
        this.output.appendLine("Shared terminal resize is not available in the pipe-based pilot.");
      }
      return;
    }
    if (event.type === "terminal.grant") return this.#handleGrant(event);
    if (event.type === "terminal.output") return this.#handleOutput(event);
    if (event.type === "terminal.exit" || event.type === "terminal.close") return this.#closeRemoteTerminal(event);
    if (event.type === "terminal.deny" &&
        event.payload?.recipientParticipantId === this.session.participantId &&
        typeof event.payload?.requestId === "string") {
      const timeout = this.outstandingRequests.get(event.payload.requestId);
      if (timeout) clearTimeout(timeout);
      this.outstandingRequests.delete(event.payload.requestId);
      void this.vscode.window.showWarningMessage(
        this.vscode.l10n.t("The session owner did not approve the shared terminal request.")
      );
    }
  }

  async #handleRequest(event) {
    const requestId = event.payload?.requestId;
    if (!requestId) return;
    if (this.pendingRequests.has(requestId) || this.pendingRequests.size >= 2) {
      this.realtime.sendMessage("terminal.deny", {
        requestId, recipientParticipantId: event.senderId, reasonCode: "not-available"
      });
      return;
    }
    this.pendingRequests.add(requestId);
    if (!this.broker || !this.agent?.ready || event.payload?.requestedActions?.includes("input") !== true) {
      this.realtime.sendMessage("terminal.deny", {
        requestId,
        recipientParticipantId: event.senderId,
        reasonCode: "not-available"
      });
      this.pendingRequests.delete(requestId);
      return;
    }
    const terminalId = randomUUID();
    const resourceId = createHash("sha256").update(this.workspaceDirectory).digest("hex");
    let grant;
    try {
      grant = await this.broker.requestGrant({
        requesterParticipantId: event.senderId,
        capability: "terminal.session",
        resourceId,
        actions: ["start", "input", "readOutput"],
        ttlMs: Math.min(
          Number.isSafeInteger(event.payload.requestedTtlMs) ? event.payload.requestedTtlMs : TERMINAL_TTL_MS,
          TERMINAL_TTL_MS
        )
      });
      await this.broker.startTerminal({
        grantId: grant.id,
        terminalId,
        cwd: this.workspaceDirectory
      });
      const active = { grantId: grant.id, participantId: event.senderId, hostTerminalState: null };
      this.activeHostTerminals.set(terminalId, active);
      active.hostTerminalState = this.#createHostTerminal(terminalId, grant.id);
      const delivered = this.realtime.sendMessage("terminal.grant", {
        terminalId,
        requestId,
        grantId: grant.id,
        recipientParticipantId: event.senderId,
        actions: ["input", "readOutput"],
        expiresAt: grant.expiresAt
      });
      if (!delivered) {
        await this.#closeHostTerminal(terminalId, "revoked", false);
        throw new Error("The collaboration connection was lost before the terminal grant could be delivered.");
      }
    } catch (error) {
      if (grant) await this.broker.revokeGrant(grant.id).catch(() => {});
      this.realtime.sendMessage("terminal.deny", {
        requestId: event.payload?.requestId,
        recipientParticipantId: event.senderId,
        reasonCode: error.code === "LOCAL_CONSENT_REQUIRED" ? "host-denied" : "not-available"
      });
      this.output.appendLine("Shared terminal request rejected: " + error.message);
    } finally {
      this.pendingRequests.delete(requestId);
    }
  }

  #createHostTerminal(terminalId, grantId) {
    const writeEmitter = new this.vscode.EventEmitter();
    const closeEmitter = new this.vscode.EventEmitter();
    const state = { writeEmitter, closeEmitter, closed: false, terminal: null };
    const close = () => {
      if (state.closed) return;
      void this.#closeHostTerminal(terminalId, "host-closed");
    };
    const pty = {
      onDidWrite: writeEmitter.event,
      onDidClose: closeEmitter.event,
      open: () => {},
      close,
      handleInput: (data) => {
        if (state.closed) return;
        const bytes = Buffer.from(data, "utf8");
        for (let offset = 0; offset < bytes.length; offset += MAX_TERMINAL_INPUT_CHUNK_BYTES) {
          const chunk = bytes.subarray(offset, offset + MAX_TERMINAL_INPUT_CHUNK_BYTES);
          void this.broker.sendHostTerminalInput({
            grantId, terminalId, dataBase64: chunk.toString("base64")
          }).catch((error) => {
            this.output.appendLine("Local host terminal input rejected: " + error.message);
            close();
          });
        }
      }
    };
    state.terminal = this.vscode.window.createTerminal({
      name: this.vscode.l10n.t("Shared terminal · host"),
      pty
    });
    state.terminal.show();
    return state;
  }

  #disposeHostTerminal(state) {
    if (!state || state.closed) return;
    state.closed = true;
    state.closeEmitter.fire();
    state.writeEmitter.dispose();
    state.closeEmitter.dispose();
    state.terminal?.dispose();
  }

  async #handleInput(event) {
    const payload = event.payload ?? {};
    const active = this.activeHostTerminals.get(payload.terminalId);
    if (!active || active.grantId !== payload.grantId || active.participantId !== event.senderId) return;
    try {
      await this.broker.sendTerminalInput({
        grantId: active.grantId,
        terminalId: payload.terminalId,
        participantId: event.senderId,
        dataBase64: payload.dataBase64
      });
    } catch (error) {
      this.output.appendLine("Shared terminal input rejected: " + error.message);
      await this.#closeHostTerminal(payload.terminalId, "revoked");
    }
  }

  async #handleRemoteClose(event) {
    const payload = event.payload ?? {};
    const active = this.activeHostTerminals.get(payload.terminalId);
    if (!active || active.grantId !== payload.grantId || active.participantId !== event.senderId) return;
    await this.#closeHostTerminal(payload.terminalId, "host-closed", false);
  }

  async #closeHostTerminal(terminalId, reasonCode, notifyRemote = true) {
    const active = this.activeHostTerminals.get(terminalId);
    if (!active) return;
    this.activeHostTerminals.delete(terminalId);
    this.#disposeHostTerminal(active.hostTerminalState);
    try {
      await this.broker.closeTerminal({ grantId: active.grantId, terminalId });
    } catch (error) {
      this.output.appendLine("Could not close shared terminal: " + error.message);
      await this.broker.revokeGrant(active.grantId).catch(() => {});
    }
    if (notifyRemote) {
      this.realtime.sendMessage("terminal.close", {
        terminalId,
        grantId: active.grantId,
        recipientParticipantId: active.participantId,
        reasonCode
      });
    }
  }

  #handleGrant(event) {
    const payload = event.payload ?? {};
    if (payload.recipientParticipantId !== this.session.participantId ||
        typeof payload.terminalId !== "string" || typeof payload.grantId !== "string" ||
        typeof payload.requestId !== "string") return;
    const requestTimeout = this.outstandingRequests.get(payload.requestId);
    if (!requestTimeout) return;
    clearTimeout(requestTimeout);
    this.outstandingRequests.delete(payload.requestId);
    if (this.remoteTerminals.has(payload.terminalId)) return;
    const writeEmitter = new this.vscode.EventEmitter();
    const closeEmitter = new this.vscode.EventEmitter();
    const terminalState = {
      terminalId: payload.terminalId,
      grantId: payload.grantId,
      writeEmitter,
      closeEmitter,
      expectedSequence: 0,
      closed: false
    };
    const close = (notifyOwner) => {
      if (terminalState.closed) return;
      terminalState.closed = true;
      this.remoteTerminals.delete(payload.terminalId);
      if (notifyOwner) {
        this.realtime.sendMessage("terminal.close", {
          terminalId: payload.terminalId,
          grantId: payload.grantId,
          reasonCode: "participant-closed"
        });
      }
      closeEmitter.fire();
      writeEmitter.dispose();
      closeEmitter.dispose();
    };
    const pty = {
      onDidWrite: writeEmitter.event,
      onDidClose: closeEmitter.event,
      open: () => {},
      close: () => close(true),
      handleInput: (data) => {
        if (terminalState.closed) return;
        const bytes = Buffer.from(data, "utf8");
        for (let offset = 0; offset < bytes.length; offset += MAX_TERMINAL_INPUT_CHUNK_BYTES) {
          const chunk = bytes.subarray(offset, offset + MAX_TERMINAL_INPUT_CHUNK_BYTES);
          const sent = this.realtime.sendMessage("terminal.input", {
            terminalId: payload.terminalId,
            grantId: payload.grantId,
            dataBase64: chunk.toString("base64")
          });
          if (!sent) {
            close(false);
            break;
          }
        }
      }
    };
    const terminal = this.vscode.window.createTerminal({
      name: this.vscode.l10n.t("Shared terminal · {0}", event.senderId),
      pty
    });
    terminalState.terminal = terminal;
    this.remoteTerminals.set(payload.terminalId, terminalState);
    terminal.show();
  }

  #handleOutput(event) {
    const payload = event.payload ?? {};
    if (payload.recipientParticipantId !== this.session.participantId) return;
    const terminal = this.remoteTerminals.get(payload.terminalId);
    if (!terminal || terminal.closed || payload.sequence !== terminal.expectedSequence ||
        typeof payload.dataBase64 !== "string") return;
    terminal.expectedSequence += 1;
    terminal.writeEmitter.fire(Buffer.from(payload.dataBase64, "base64").toString("utf8"));
  }

  #closeRemoteTerminal(event) {
    const payload = event.payload ?? {};
    if (payload.recipientParticipantId !== undefined &&
        payload.recipientParticipantId !== this.session.participantId) return;
    const terminal = this.remoteTerminals.get(payload.terminalId);
    if (!terminal || (payload.grantId && terminal.grantId !== payload.grantId)) return;
    terminal.closed = true;
    this.remoteTerminals.delete(payload.terminalId);
    terminal.closeEmitter.fire(payload.exitCode);
    terminal.writeEmitter.dispose();
    terminal.closeEmitter.dispose();
    terminal.terminal?.dispose();
  }

  updateParticipants(items) {
    const participants = items ?? [];
    const self = participants.find((item) => item.participantId === this.session.participantId);
    if (self && ["owner", "editor", "viewer"].includes(self.role)) {
      this.session = { ...this.session, role: self.role };
    }
    if (this.session.role !== "editor") {
      for (const timeout of this.outstandingRequests.values()) clearTimeout(timeout);
      this.outstandingRequests.clear();
      for (const terminal of this.remoteTerminals.values()) {
        terminal.closed = true;
        terminal.closeEmitter.fire();
        terminal.writeEmitter.dispose();
        terminal.closeEmitter.dispose();
        terminal.terminal?.dispose();
      }
      this.remoteTerminals.clear();
    }
    if (this.session.role !== "owner" || !this.broker) return;
    const activeIds = new Set(participants
      .filter((item) => item.role === "editor")
      .map((item) => item.participantId));
    for (const [terminalId, terminal] of this.activeHostTerminals) {
      if (!activeIds.has(terminal.participantId)) {
        void this.#closeHostTerminal(terminalId, "revoked");
      }
    }
  }

  async emergencyStop() {
    if (this.session.role !== "owner" || !this.broker) {
      throw new Error(this.vscode.l10n.t("Only the session owner can stop shared terminals."));
    }
    await this.broker.emergencyStop();
    for (const [terminalId, active] of this.activeHostTerminals) {
      this.#disposeHostTerminal(active.hostTerminalState);
      this.realtime.sendMessage("terminal.close", {
        terminalId,
        grantId: active.grantId,
        recipientParticipantId: active.participantId,
        reasonCode: "revoked"
      });
    }
    this.activeHostTerminals.clear();
    return true;
  }

  async stop() {
    if (this.stopped) return;
    this.stopped = true;
    for (const terminal of this.remoteTerminals.values()) {
      terminal.closed = true;
      terminal.closeEmitter.fire();
      terminal.writeEmitter.dispose();
      terminal.closeEmitter.dispose();
      terminal.terminal?.dispose();
    }
    this.remoteTerminals.clear();
    for (const timeout of this.outstandingRequests.values()) clearTimeout(timeout);
    this.outstandingRequests.clear();
    for (const active of this.activeHostTerminals.values()) {
      this.#disposeHostTerminal(active.hostTerminalState);
    }
    this.activeHostTerminals.clear();
    if (this.broker) {
      await this.broker.emergencyStop().catch(() => {});
      await this.broker.revokeSession("session-ended").catch(() => {});
    }
    if (this.agent) await this.agent.shutdown().catch(() => this.agent.forceTerminate());
    this.broker = null;
    this.authority = null;
    this.agent = null;
  }
}

module.exports = { SharedTerminalManager };
