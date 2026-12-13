import { fork, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";

const IPC_VERSION = 1;
const MAX_IPC_MESSAGE_BYTES = 64 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function safeId(value) {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);
}

function safeEnvironment() {
  const allowed = ["PATH", "HOME", "USERPROFILE", "TMP", "TEMP", "SystemRoot", "WINDIR"];
  return Object.fromEntries(allowed.filter((key) => typeof process.env[key] === "string")
    .map((key) => [key, process.env[key]]));
}

function waitForExit(child, timeoutMs) {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve(true);
    let timer;
    const onExit = () => {
      clearTimeout(timer);
      resolve(true);
    };
    child.once("exit", onExit);
    timer = setTimeout(() => {
      child.off("exit", onExit);
      resolve(false);
    }, timeoutMs);
    timer.unref?.();
  });
}

export class LocalAgentClient extends EventEmitter {
  #agentPath;
  #spawn;
  #timeoutMs;
  #child = null;
  #nextSequence = 0;
  #lastResponseSequence = 0;
  #pending = new Map();
  #closing = false;
  #handshakeComplete = false;
  #sessionId = null;
  #hostParticipantId = null;

  constructor({ agentPath, spawn = fork, timeoutMs = 5_000 } = {}) {
    super();
    if (typeof agentPath !== "string" || agentPath.length === 0) {
      throw new TypeError("agentPath is required.");
    }
    if (typeof spawn !== "function") throw new TypeError("spawn must be a function.");
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 30_000) {
      throw new RangeError("timeoutMs must be between 100 and 30000.");
    }
    this.#agentPath = agentPath;
    this.#spawn = spawn;
    this.#timeoutMs = timeoutMs;
  }

  get ready() {
    return Boolean(this.#handshakeComplete && this.#child?.connected && this.#sessionId && this.#hostParticipantId);
  }

  async start({ sessionId, hostParticipantId }) {
    if (this.#child) throw new Error("Local agent is already started.");
    if (!safeId(sessionId) || !safeId(hostParticipantId)) {
      throw new TypeError("A valid session and local host identity are required.");
    }
    this.#sessionId = sessionId;
    this.#hostParticipantId = hostParticipantId;
    this.#nextSequence = 0;
    this.#lastResponseSequence = 0;
    this.#pending.clear();
    this.#closing = false;
    this.#handshakeComplete = false;
    const child = this.#spawn(this.#agentPath, [], {
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      env: safeEnvironment(),
      execArgv: process.execArgv.filter((argument) => argument === "--ms-enable-electron-run-as-node"),
      serialization: "json",
      windowsHide: true
    });
    this.#child = child;
    child.on("message", (message) => {
      if (this.#child === child) this.#handleMessage(message);
    });
    child.on("error", (error) => {
      if (this.#child === child) this.#fail(error);
    });
    child.on("exit", (code, signal) => {
      if (!this.#closing && this.#child === child) {
        this.#fail(new Error(`Local agent exited unexpectedly (${code ?? signal ?? "unknown"}).`));
      }
      this.emit("exit", { code, signal });
    });

    const nonce = randomUUID();
    const ready = await this.#request("agent.hello", {
      nonce, sessionId, hostParticipantId
    }, "agent.ready");
    if (ready.payload.nonce !== nonce ||
        ready.payload.sessionId !== sessionId ||
        ready.payload.hostParticipantId !== hostParticipantId ||
        ready.payload.agentVersion !== "0.1.0") {
      this.#fail(new Error("Local agent handshake did not match this session and host."));
      throw new Error("Local agent handshake failed.");
    }
    this.#handshakeComplete = true;
    this.emit("ready", { sessionId, hostParticipantId, agentVersion: ready.payload.agentVersion });
    return ready.payload;
  }

  #handleMessage(message) {
    if (!isRecord(message) || Object.keys(message).some((key) =>
      !["protocolVersion", "sequence", "requestId", "type", "payload"].includes(key)) ||
      message.protocolVersion !== IPC_VERSION ||
      message.sequence !== this.#lastResponseSequence + 1 ||
      !UUID.test(message.requestId ?? "") ||
      typeof message.type !== "string" || !isRecord(message.payload) ||
      Buffer.byteLength(JSON.stringify(message), "utf8") > MAX_IPC_MESSAGE_BYTES) {
      this.#fail(new Error("Local agent sent a malformed or out-of-sequence IPC message."));
      return;
    }
    this.#lastResponseSequence = message.sequence;
    if (message.type === "agent.event") {
      this.#handleAgentEvent(message.payload);
      return;
    }
    const pending = this.#pending.get(message.requestId);
    if (!pending) {
      this.#fail(new Error("Local agent sent an unsolicited IPC response."));
      return;
    }
    this.#pending.delete(message.requestId);
    clearTimeout(pending.timer);
    if (message.type === "agent.error") {
      const error = new Error(message.payload.message || "Local agent rejected the request.");
      error.code = message.payload.code || "AGENT_ERROR";
      pending.reject(error);
      return;
    }
    if (message.type !== pending.expectedType) {
      pending.reject(new Error("Local agent response type did not match the request."));
      return;
    }
    pending.resolve(message);
  }

  #handleAgentEvent(payload) {
    if (!isRecord(payload) || typeof payload.eventType !== "string") {
      this.#fail(new Error("Local agent sent a malformed event."));
      return;
    }
    const { eventType, ...event } = payload;
    if (!safeId(event.terminalId) || !UUID.test(event.grantId ?? "") ||
        !safeId(event.recipientParticipantId)) {
      this.#fail(new Error("Local agent event identity is invalid."));
      return;
    }
    if (eventType === "terminal.output") {
      if (!Number.isSafeInteger(event.sequence) || event.sequence < 0 ||
          typeof event.dataBase64 !== "string" || event.dataBase64.length > 32 * 1024 ||
          !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(event.dataBase64)) {
        this.#fail(new Error("Local agent terminal output is invalid."));
        return;
      }
      this.emit("terminalOutput", Object.freeze(event));
      return;
    }
    if (eventType === "terminal.exit") {
      if ((event.exitCode !== undefined && !Number.isInteger(event.exitCode)) ||
          (event.signal !== undefined && (typeof event.signal !== "string" || event.signal.length > 32)) ||
          (event.exitCode === undefined && event.signal === undefined)) {
        this.#fail(new Error("Local agent terminal exit event is invalid."));
        return;
      }
      this.emit("terminalExit", Object.freeze(event));
      return;
    }
    if (eventType === "terminal.error") {
      if (event.reasonCode !== "shell-error") {
        this.#fail(new Error("Local agent terminal error event is invalid."));
        return;
      }
      this.emit("terminalError", Object.freeze(event));
      return;
    }
    this.#fail(new Error("Local agent sent an unsupported event type."));
  }

  #request(type, payload, expectedType) {
    const child = this.#child;
    if (!child?.connected) return Promise.reject(new Error("Local agent is not connected."));
    const envelope = {
      protocolVersion: IPC_VERSION,
      sequence: ++this.#nextSequence,
      requestId: randomUUID(),
      type,
      payload
    };
    if (Buffer.byteLength(JSON.stringify(envelope), "utf8") > MAX_IPC_MESSAGE_BYTES) {
      return Promise.reject(new RangeError("Local agent IPC message exceeds the configured limit."));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(envelope.requestId);
        reject(new Error("Local agent IPC request timed out."));
        this.#fail(new Error("Local agent did not respond within the timeout."));
      }, this.#timeoutMs);
      this.#pending.set(envelope.requestId, { resolve, reject, expectedType, timer });
      child.send(envelope, (error) => {
        if (!error) return;
        const pending = this.#pending.get(envelope.requestId);
        if (!pending) return;
        this.#pending.delete(envelope.requestId);
        clearTimeout(pending.timer);
        pending.reject(error);
        this.#fail(error);
      });
    });
  }

  async ping() {
    return this.#request("agent.ping", {}, "agent.pong");
  }

  async registerGrant(grant) {
    if (!this.ready) throw new Error("Local agent handshake is not complete.");
    if (!grant || grant.status !== "active" || grant.hostParticipantId !== this.#hostParticipantId ||
        grant.sessionId !== this.#sessionId) {
      throw new TypeError("Only an active grant for this local host and session can be registered.");
    }
    return this.#request("grant.register", {
      grantId: grant.id,
      sessionId: grant.sessionId,
      hostParticipantId: grant.hostParticipantId,
      granteeParticipantId: grant.granteeParticipantId,
      capability: grant.capability,
      resourceId: grant.resourceId,
      actions: [...grant.actions],
      expiresAt: grant.expiresAt
    }, "agent.ack");
  }

  async authorize({ grantId, participantId, capability, resourceId, action }) {
    if (!this.ready) throw new Error("Local agent handshake is not complete.");
    if (!safeId(participantId)) throw new TypeError("participantId must be a safe identifier.");
    return this.#request("grant.authorize", {
      grantId, sessionId: this.#sessionId, participantId, capability, resourceId, action
    }, "agent.authorized");
  }

  async revokeGrant(grantId) {
    return this.#request("grant.revoke", {
      grantId, hostParticipantId: this.#hostParticipantId
    }, "agent.ack");
  }

  async startTerminal({ terminalId, grantId, cwd }) {
    if (!this.ready) throw new Error("Local agent handshake is not complete.");
    return this.#request("terminal.start", {
      terminalId, grantId, hostParticipantId: this.#hostParticipantId, cwd
    }, "agent.ack");
  }

  async sendTerminalInput({ terminalId, grantId, participantId, dataBase64 }) {
    if (!this.ready) throw new Error("Local agent handshake is not complete.");
    return this.#request("terminal.input", {
      terminalId, grantId, participantId, dataBase64
    }, "agent.ack");
  }

  async sendHostTerminalInput({ terminalId, grantId, dataBase64 }) {
    if (!this.ready) throw new Error("Local agent handshake is not complete.");
    return this.#request("terminal.hostInput", {
      terminalId, grantId, hostParticipantId: this.#hostParticipantId, dataBase64
    }, "agent.ack");
  }

  async closeTerminal({ terminalId, grantId }) {
    if (!this.ready) throw new Error("Local agent handshake is not complete.");
    return this.#request("terminal.close", {
      terminalId, grantId, hostParticipantId: this.#hostParticipantId
    }, "agent.ack");
  }

  async resizeTerminal({ terminalId, grantId, cols, rows }) {
    if (!this.ready) throw new Error("Local agent handshake is not complete.");
    return this.#request("terminal.resize", { terminalId, grantId, cols, rows }, "agent.ack");
  }

  async emergencyStop() {
    return this.#request("agent.emergencyStop", {
      hostParticipantId: this.#hostParticipantId
    }, "agent.ack");
  }

  async resetEmergencyStop({ locallyApproved } = {}) {
    if (locallyApproved !== true) {
      throw new Error("A fresh local host confirmation is required to resume the agent.");
    }
    return this.#request("agent.resetEmergencyStop", {
      hostParticipantId: this.#hostParticipantId,
      localApproval: true
    }, "agent.ack");
  }

  forceTerminate() {
    const child = this.#child;
    if (!child) return false;
    this.#closing = true;
    const error = new Error("Local agent was force-terminated by the host.");
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.#pending.clear();
    this.#child = null;
    this.#sessionId = null;
    this.#hostParticipantId = null;
    this.#handshakeComplete = false;
    if (process.platform === "win32" && Number.isInteger(child.pid)) {
      const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore"
      });
      killer.on("error", () => child.kill());
      killer.on("exit", (code) => {
        if (code !== 0) child.kill();
      });
    } else {
      child.kill("SIGTERM");
    }
    this.emit("agentError", error);
    return true;
  }

  async shutdown() {
    const child = this.#child;
    if (!child) return;
    this.#closing = true;
    let graceful = false;
    try {
      await this.#request("agent.shutdown", {}, "agent.ack");
      child.disconnect?.();
      graceful = await waitForExit(child, 4_500);
    } catch (error) {
      if (!child.killed) child.kill("SIGTERM");
      throw error;
    } finally {
      if (!graceful && child.exitCode === null && child.signalCode === null) {
        if (process.platform === "win32" && Number.isInteger(child.pid)) {
          const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
            windowsHide: true,
            stdio: "ignore"
          });
          killer.on("error", () => child.kill("SIGKILL"));
          killer.on("exit", (code) => { if (code !== 0) child.kill("SIGKILL"); });
        } else {
          child.kill("SIGKILL");
        }
      }
      if (this.#child === child) this.#child = null;
      this.#sessionId = null;
      this.#hostParticipantId = null;
      this.#handshakeComplete = false;
    }
  }

  #fail(error) {
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.#pending.clear();
    if (this.#child && !this.#closing) this.#child.kill();
    this.#child = null;
    this.#sessionId = null;
    this.#hostParticipantId = null;
    this.#handshakeComplete = false;
    this.emit("agentError", error);
  }
}
