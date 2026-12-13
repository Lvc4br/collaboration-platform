import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import path from "node:path";

const IPC_VERSION = 1;
const MAX_IPC_MESSAGE_BYTES = 64 * 1024;
const MAX_GRANT_TTL_MS = 60 * 60 * 1000;
const MAX_TERMINAL_INPUT_BYTES = 4 * 1024;
const MAX_TERMINAL_OUTPUT_CHUNK_BYTES = 16 * 1024;
const MAX_TERMINALS = 4;
const MAX_QUEUED_OUTPUT_BYTES = 256 * 1024;
const CAPABILITY_ACTIONS = Object.freeze({
  "workspace.file": ["read", "write"],
  "terminal.session": ["start", "input", "resize", "readOutput", "terminate"],
  "port.forward": ["open", "connect", "disconnect", "close"],
  "debug.session": ["attach", "inspect", "pause", "continue", "step", "detach"],
  "process.inspect": ["list", "inspect"]
});
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

let incomingSequence = 0;
let outgoingSequence = 0;
let ready = false;
let emergencyStopped = false;
let activeSessionId = null;
let trustedHostParticipantId = null;
const grants = new Map();
const terminals = new Map();
let queuedOutputBytes = 0;
let shutdownRequested = false;
let shutdownTimer = null;

function send(requestId, type, payload) {
  if (typeof process.send !== "function" || !process.connected) return;
  const envelope = {
    protocolVersion: IPC_VERSION,
    sequence: ++outgoingSequence,
    requestId,
    type,
    payload
  };
  if (Buffer.byteLength(JSON.stringify(envelope), "utf8") > MAX_IPC_MESSAGE_BYTES) {
    process.disconnect();
    return;
  }
  process.send(envelope);
}

function error(requestId, code, message) {
  send(requestId, "agent.error", { code, message });
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function safeId(value) {
  return typeof value === "string" && IDENTIFIER.test(value);
}

function validateGrant(payload) {
  if (!isRecord(payload) || Object.keys(payload).some((key) => ![
    "grantId", "sessionId", "hostParticipantId", "granteeParticipantId",
    "capability", "resourceId", "actions", "expiresAt"
  ].includes(key))) return false;
  if (!UUID.test(payload.grantId ?? "") || !safeId(payload.sessionId) ||
      !safeId(payload.hostParticipantId) || !safeId(payload.granteeParticipantId) ||
      !safeId(payload.resourceId) || !CAPABILITY_ACTIONS[payload.capability]) return false;
  if (!Array.isArray(payload.actions) || payload.actions.length < 1 ||
      payload.actions.length > CAPABILITY_ACTIONS[payload.capability].length ||
      new Set(payload.actions).size !== payload.actions.length ||
      payload.actions.some((action) => !CAPABILITY_ACTIONS[payload.capability].includes(action))) return false;
  const expiry = Date.parse(payload.expiresAt);
  return Number.isFinite(expiry) && expiry > Date.now() && expiry - Date.now() <= MAX_GRANT_TTL_MS;
}


function sendEvent(eventType, payload) {
  if (typeof process.send !== "function" || !process.connected) return false;
  const envelope = {
    protocolVersion: IPC_VERSION,
    sequence: ++outgoingSequence,
    requestId: randomUUID(),
    type: "agent.event",
    payload: { eventType, ...payload }
  };
  const serialized = JSON.stringify(envelope);
  const bytes = Buffer.byteLength(serialized, "utf8");
  if (bytes > MAX_IPC_MESSAGE_BYTES || queuedOutputBytes + bytes > MAX_QUEUED_OUTPUT_BYTES) {
    return false;
  }
  queuedOutputBytes += bytes;
  const accepted = process.send(envelope, (sendError) => {
    queuedOutputBytes = Math.max(0, queuedOutputBytes - bytes);
    if (sendError) {
      for (const terminal of terminals.values()) terminateTerminal(terminal);
    }
  });
  if (!accepted) return false;
  return true;
}

function safeShellEnvironment() {
  const allowed = ["PATH", "HOME", "USERPROFILE", "TMP", "TEMP", "SystemRoot", "WINDIR"];
  return Object.fromEntries(allowed.filter((key) => typeof process.env[key] === "string")
    .map((key) => [key, process.env[key]]));
}

function maybeFinishShutdown() {
  if (!shutdownRequested || terminals.size > 0) return;
  if (shutdownTimer) clearTimeout(shutdownTimer);
  process.exit(0);
}

function requestShutdown() {
  if (shutdownRequested) return;
  shutdownRequested = true;
  terminateAllTerminals();
  shutdownTimer = setTimeout(() => {
    for (const terminal of terminals.values()) terminal.child.kill();
    process.exit(1);
  }, 3_000);
  shutdownTimer.unref?.();
  maybeFinishShutdown();
}

function terminateTerminal(terminal) {
  if (!terminal || terminal.terminating || terminal.child.exitCode !== null) return;
  terminal.terminating = true;
  const pid = terminal.child.pid;
  if (!pid) {
    terminal.child.kill();
    return;
  }
  if (process.platform === "win32") {
    const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore"
    });
    killer.on("error", () => terminal.child.kill());
    killer.on("exit", (code) => {
      if (code !== 0) terminal.child.kill();
    });
    return;
  }
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    terminal.child.kill("SIGTERM");
  }
  const forceTimer = setTimeout(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      terminal.child.kill("SIGKILL");
    }
  }, 1_500);
  forceTimer.unref?.();
}

function terminateRemainingProcessGroup(terminal) {
  if (process.platform === "win32" || !terminal?.child.pid) return Promise.resolve();
  const processGroupId = terminal.child.pid;
  try {
    // A shell can exit while background descendants remain in its detached
    // process group. Reap that group as part of terminal lifecycle cleanup.
    process.kill(-processGroupId, "SIGTERM");
  } catch {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const deadline = Date.now() + 1_500;
    const poll = () => {
      // Do not signal a process-group ID after the original group has gone;
      // the numeric ID could eventually be reused by an unrelated process.
      try {
        process.kill(-processGroupId, 0);
      } catch {
        resolve();
        return;
      }
      if (Date.now() >= deadline) {
        try { process.kill(-processGroupId, "SIGKILL"); } catch {}
        resolve();
        return;
      }
      // Keep the timer referenced: shutdown must not exit before cleanup ends.
      setTimeout(poll, 50);
    };
    setTimeout(poll, 50);
  });
}

function terminateAllTerminals() {
  for (const terminal of terminals.values()) terminateTerminal(terminal);
}

function isValidBase64(value, maxBytes) {
  if (typeof value !== "string" || value.length === 0 || value.length > Math.ceil(maxBytes / 3) * 4 + 4) {
    return false;
  }
  const bytes = Buffer.from(value, "base64");
  return bytes.length <= maxBytes && bytes.toString("base64") === value;
}

function emitTerminalOutput(terminal, chunk) {
  for (let offset = 0; offset < chunk.length; offset += MAX_TERMINAL_OUTPUT_CHUNK_BYTES) {
    const part = chunk.subarray(offset, offset + MAX_TERMINAL_OUTPUT_CHUNK_BYTES);
    const sent = sendEvent("terminal.output", {
      terminalId: terminal.terminalId,
      grantId: terminal.grantId,
      recipientParticipantId: terminal.granteeParticipantId,
      sequence: terminal.sequence++,
      dataBase64: part.toString("base64")
    });
    if (!sent) {
      terminateTerminal(terminal);
      return;
    }
  }
}

function startTerminal(payload, requestId) {
  const allowedKeys = ["terminalId", "grantId", "hostParticipantId", "cwd"];
  if (Object.keys(payload).some((key) => !allowedKeys.includes(key)) ||
      !safeId(payload.terminalId) || !UUID.test(payload.grantId ?? "") ||
      payload.hostParticipantId !== trustedHostParticipantId ||
      typeof payload.cwd !== "string" || payload.cwd.length > 2048 ||
      !path.isAbsolute(payload.cwd)) {
    return error(requestId, "TERMINAL_START_INVALID", "Terminal start request is invalid.");
  }
  const grant = grants.get(payload.grantId);
  if (!grant || grant.sessionId !== activeSessionId ||
      grant.hostParticipantId !== trustedHostParticipantId ||
      grant.capability !== "terminal.session" ||
      !grant.actions.includes("start") || !grant.actions.includes("input") || !grant.actions.includes("readOutput") ||
      Date.parse(grant.expiresAt) <= Date.now()) {
    return error(requestId, "GRANT_DENIED", "An active terminal grant is required to start a shared shell.");
  }
  if (terminals.size >= MAX_TERMINALS || terminals.has(payload.terminalId) ||
      [...terminals.values()].some((terminal) => terminal.grantId === payload.grantId)) {
    return error(requestId, "TERMINAL_LIMIT", "A terminal already exists for this grant or the local limit was reached.");
  }
  let approvedWorkingDirectory;
  try {
    approvedWorkingDirectory = realpathSync(payload.cwd);
    if (!statSync(approvedWorkingDirectory).isDirectory()) {
      return error(requestId, "TERMINAL_CWD_INVALID", "The approved working directory is not a directory.");
    }
  } catch {
    return error(requestId, "TERMINAL_CWD_INVALID", "The approved working directory is unavailable.");
  }
  const resourceId = createHash("sha256").update(approvedWorkingDirectory).digest("hex");
  if (grant.resourceId !== resourceId) {
    return error(requestId, "TERMINAL_SCOPE_MISMATCH", "The working directory is outside the locally approved terminal scope.");
  }

  const shell = process.platform === "win32" ? (process.env.ComSpec || "cmd.exe") : (process.env.SHELL || "/bin/sh");
  const args = process.platform === "win32" ? ["/Q"] : ["-i"];
  let child;
  try {
    child = spawn(shell, args, {
      cwd: approvedWorkingDirectory,
      env: safeShellEnvironment(),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32"
    });
  } catch {
    return error(requestId, "TERMINAL_SPAWN_FAILED", "The local shell could not be started.");
  }

  const terminal = {
    terminalId: payload.terminalId,
    grantId: payload.grantId,
    granteeParticipantId: grant.granteeParticipantId,
    child,
    sequence: 0,
    terminating: false,
    expiryTimer: null
  };
  terminal.expiryTimer = setTimeout(() => terminateTerminal(terminal),
    Math.max(0, Date.parse(grant.expiresAt) - Date.now()));
  terminal.expiryTimer.unref?.();
  terminals.set(terminal.terminalId, terminal);
  child.stdout.on("data", (chunk) => emitTerminalOutput(terminal, chunk));
  child.stderr.on("data", (chunk) => emitTerminalOutput(terminal, chunk));
  child.on("error", () => {
    sendEvent("terminal.error", {
      terminalId: terminal.terminalId,
      grantId: terminal.grantId,
      recipientParticipantId: terminal.granteeParticipantId,
      reasonCode: "shell-error"
    });
  });
  child.on("exit", (exitCode, signal) => {
    if (terminal.expiryTimer) clearTimeout(terminal.expiryTimer);
    const processGroupCleanup = terminateRemainingProcessGroup(terminal);
    if (process.connected) {
      sendEvent("terminal.exit", {
        terminalId: terminal.terminalId,
        grantId: terminal.grantId,
        recipientParticipantId: terminal.granteeParticipantId,
        ...(exitCode === null ? {} : { exitCode }),
        ...(signal ? { signal } : {})
      });
    }
    // Keep the terminal in the lifecycle registry until descendants are gone.
    // Otherwise requestShutdown() could observe an empty map and exit while
    // this asynchronous process-group cleanup is still running.
    processGroupCleanup.finally(() => {
      terminals.delete(terminal.terminalId);
      maybeFinishShutdown();
    });
  });
  send(requestId, "agent.ack", {
    acknowledgedType: "terminal.start",
    terminalId: terminal.terminalId,
    shellKind: process.platform === "win32" ? "cmd" : "posix-shell",
    pty: false
  });
}

function writeTerminalInput(payload, requestId) {
  if (Object.keys(payload).some((key) => !["terminalId", "grantId", "participantId", "dataBase64"].includes(key)) ||
      !safeId(payload.terminalId) || !UUID.test(payload.grantId ?? "") ||
      !safeId(payload.participantId) || !isValidBase64(payload.dataBase64, MAX_TERMINAL_INPUT_BYTES)) {
    return error(requestId, "TERMINAL_INPUT_INVALID", "Terminal input request is invalid.");
  }
  const grant = grants.get(payload.grantId);
  const terminal = terminals.get(payload.terminalId);
  if (!grant || !terminal || terminal.grantId !== payload.grantId ||
      grant.granteeParticipantId !== payload.participantId ||
      terminal.granteeParticipantId !== payload.participantId ||
      grant.capability !== "terminal.session" || !grant.actions.includes("input") ||
      Date.parse(grant.expiresAt) <= Date.now() || emergencyStopped) {
    return error(requestId, "GRANT_DENIED", "Terminal input is outside the active local grant.");
  }
  const bytes = Buffer.from(payload.dataBase64, "base64");
  if (!terminal.child.stdin.write(bytes)) {
    return error(requestId, "TERMINAL_BACKPRESSURE", "The local shell input buffer is full.");
  }
  send(requestId, "agent.ack", { acknowledgedType: "terminal.input", terminalId: terminal.terminalId });
}


function writeHostTerminalInput(payload, requestId) {
  if (Object.keys(payload).some((key) => !["terminalId", "grantId", "hostParticipantId", "dataBase64"].includes(key)) ||
      !safeId(payload.terminalId) || !UUID.test(payload.grantId ?? "") ||
      payload.hostParticipantId !== trustedHostParticipantId ||
      !isValidBase64(payload.dataBase64, MAX_TERMINAL_INPUT_BYTES)) {
    return error(requestId, "TERMINAL_HOST_INPUT_INVALID", "Local host terminal input is invalid.");
  }
  const grant = grants.get(payload.grantId);
  const terminal = terminals.get(payload.terminalId);
  if (!grant || !terminal || terminal.grantId !== payload.grantId ||
      grant.hostParticipantId !== trustedHostParticipantId ||
      grant.capability !== "terminal.session" || !grant.actions.includes("input") ||
      Date.parse(grant.expiresAt) <= Date.now() || emergencyStopped) {
    return error(requestId, "GRANT_DENIED", "Local host input is outside the active terminal grant.");
  }
  const bytes = Buffer.from(payload.dataBase64, "base64");
  if (!terminal.child.stdin.write(bytes)) {
    return error(requestId, "TERMINAL_BACKPRESSURE", "The local shell input buffer is full.");
  }
  send(requestId, "agent.ack", { acknowledgedType: "terminal.hostInput", terminalId: terminal.terminalId });
}

function handle(message) {
  if (!isRecord(message) || Object.keys(message).some((key) =>
    !["protocolVersion", "sequence", "requestId", "type", "payload"].includes(key)) ||
    message.protocolVersion !== IPC_VERSION || !Number.isSafeInteger(message.sequence) ||
    message.sequence !== incomingSequence + 1 || !UUID.test(message.requestId ?? "") ||
    typeof message.type !== "string" || !isRecord(message.payload) ||
    Buffer.byteLength(JSON.stringify(message), "utf8") > MAX_IPC_MESSAGE_BYTES) {
    process.disconnect?.();
    return;
  }
  incomingSequence = message.sequence;
  const { requestId, type, payload } = message;

  if (!ready) {
    if (type !== "agent.hello" || Object.keys(payload).length !== 3 ||
        !UUID.test(payload.nonce ?? "") || !safeId(payload.sessionId) ||
        !safeId(payload.hostParticipantId)) {
      error(requestId, "HANDSHAKE_REQUIRED", "Agent handshake is required.");
      process.disconnect?.();
      return;
    }
    ready = true;
    activeSessionId = payload.sessionId;
    trustedHostParticipantId = payload.hostParticipantId;
    send(requestId, "agent.ready", {
      nonce: payload.nonce,
      sessionId: activeSessionId,
      hostParticipantId: trustedHostParticipantId,
      agentVersion: "0.1.0"
    });
    return;
  }

  if (type === "agent.ping") {
    if (Object.keys(payload).length !== 0) return error(requestId, "INVALID_PAYLOAD", "Ping payload must be empty.");
    return send(requestId, "agent.pong", {});
  }

  if (type === "grant.register") {
    if (emergencyStopped) return error(requestId, "EMERGENCY_STOP", "Local agent is emergency-stopped.");
    if (!validateGrant(payload) || payload.sessionId !== activeSessionId ||
        payload.hostParticipantId !== trustedHostParticipantId) {
      return error(requestId, "INVALID_GRANT", "Grant registration payload is invalid.");
    }
    if (grants.has(payload.grantId)) return error(requestId, "GRANT_EXISTS", "Grant ID is already registered.");
    activeSessionId = payload.sessionId;
    grants.set(payload.grantId, Object.freeze({ ...payload, actions: Object.freeze([...payload.actions]) }));
    return send(requestId, "agent.ack", { acknowledgedType: type, grantId: payload.grantId });
  }

  if (type === "grant.authorize") {
    if (Object.keys(payload).some((key) => ![
      "grantId", "sessionId", "participantId", "capability", "resourceId", "action"
    ].includes(key))) return error(requestId, "INVALID_PAYLOAD", "Authorization payload contains unknown fields.");
    if (emergencyStopped) return error(requestId, "EMERGENCY_STOP", "Local agent is emergency-stopped.");
    const grant = grants.get(payload.grantId);
    if (!grant || grant.sessionId !== payload.sessionId ||
        grant.granteeParticipantId !== payload.participantId ||
        grant.capability !== payload.capability || grant.resourceId !== payload.resourceId ||
        !grant.actions.includes(payload.action) || Date.parse(grant.expiresAt) <= Date.now()) {
      return error(requestId, "GRANT_DENIED", "The requested operation is outside the registered grant.");
    }
    return send(requestId, "agent.authorized", { grantId: grant.grantId, action: payload.action });
  }

  if (type === "grant.revoke") {
    if (Object.keys(payload).some((key) => !["grantId", "hostParticipantId"].includes(key))) {
      return error(requestId, "INVALID_PAYLOAD", "Revocation payload contains unknown fields.");
    }
    const grant = grants.get(payload.grantId);
    if (!grant || grant.hostParticipantId !== payload.hostParticipantId ||
        payload.hostParticipantId !== trustedHostParticipantId) {
      return error(requestId, "HOST_APPROVAL_REQUIRED", "Only the registered local host can revoke this grant.");
    }
    for (const terminal of terminals.values()) {
      if (terminal.grantId === payload.grantId) terminateTerminal(terminal);
    }
    grants.delete(payload.grantId);
    return send(requestId, "agent.ack", { acknowledgedType: type, grantId: payload.grantId });
  }

  if (type === "agent.emergencyStop") {
    if (Object.keys(payload).length !== 1 || !safeId(payload.hostParticipantId) ||
        payload.hostParticipantId !== trustedHostParticipantId) {
      return error(requestId, "INVALID_PAYLOAD", "Emergency-stop payload is invalid.");
    }
    for (const grant of grants.values()) {
      if (grant.hostParticipantId !== payload.hostParticipantId) {
        return error(requestId, "HOST_APPROVAL_REQUIRED", "Host identity does not match registered grants.");
      }
    }
    terminateAllTerminals();
    grants.clear();
    emergencyStopped = true;
    return send(requestId, "agent.ack", { acknowledgedType: type, stopped: true });
  }

  if (type === "agent.resetEmergencyStop") {
    if (Object.keys(payload).length !== 2 || !safeId(payload.hostParticipantId) ||
        payload.hostParticipantId !== trustedHostParticipantId || payload.localApproval !== true) {
      return error(requestId, "LOCAL_CONSENT_REQUIRED", "A local host approval is required to resume the agent.");
    }
    emergencyStopped = false;
    return send(requestId, "agent.ack", { acknowledgedType: type, stopped: false });
  }

  if (type === "terminal.start") {
    if (emergencyStopped) return error(requestId, "EMERGENCY_STOP", "Local agent is emergency-stopped.");
    return startTerminal(payload, requestId);
  }

  if (type === "terminal.input") {
    if (emergencyStopped) return error(requestId, "EMERGENCY_STOP", "Local agent is emergency-stopped.");
    return writeTerminalInput(payload, requestId);
  }

  if (type === "terminal.hostInput") {
    if (emergencyStopped) return error(requestId, "EMERGENCY_STOP", "Local agent is emergency-stopped.");
    return writeHostTerminalInput(payload, requestId);
  }

  if (type === "terminal.resize") {
    return error(requestId, "TERMINAL_PTY_UNAVAILABLE", "This agent currently provides a pipe-based shell, not a resize-capable PTY.");
  }

  if (type === "terminal.close") {
    if (Object.keys(payload).some((key) => !["terminalId", "grantId", "hostParticipantId"].includes(key)) ||
        !safeId(payload.terminalId) || !UUID.test(payload.grantId ?? "") ||
        payload.hostParticipantId !== trustedHostParticipantId) {
      return error(requestId, "TERMINAL_CLOSE_INVALID", "Terminal close request is invalid.");
    }
    const terminal = terminals.get(payload.terminalId);
    if (!terminal || terminal.grantId !== payload.grantId) {
      return error(requestId, "TERMINAL_NOT_FOUND", "The local terminal does not exist.");
    }
    terminateTerminal(terminal);
    return send(requestId, "agent.ack", { acknowledgedType: type, terminalId: terminal.terminalId });
  }

  if (type === "agent.shutdown") {
    if (Object.keys(payload).length !== 0) return error(requestId, "INVALID_PAYLOAD", "Shutdown payload must be empty.");
    terminateAllTerminals();
    grants.clear();
    emergencyStopped = true;
    send(requestId, "agent.ack", { acknowledgedType: type, stopped: true });
    process.disconnect?.();
    return;
  }

  error(requestId, "UNKNOWN_MESSAGE", "Unknown local agent message type.");
}

process.on("message", handle);
process.channel?.ref();
process.on("disconnect", () => {
  grants.clear();
  requestShutdown();
});
process.on("SIGTERM", () => {
  grants.clear();
  requestShutdown();
});
process.on("SIGINT", () => {
  grants.clear();
  requestShutdown();
});
