import { randomUUID } from "node:crypto";

const IPC_VERSION = 1;
const MAX_IPC_MESSAGE_BYTES = 64 * 1024;
const MAX_GRANT_TTL_MS = 60 * 60 * 1000;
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

  if (type === "agent.shutdown") {
    if (Object.keys(payload).length !== 0) return error(requestId, "INVALID_PAYLOAD", "Shutdown payload must be empty.");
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
  process.exit(0);
});
