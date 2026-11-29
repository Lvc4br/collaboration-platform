export const PROTOCOL_VERSION = 1;

export const MESSAGE_TYPES = Object.freeze([
  "session.join",
  "session.leave",
  "session.closed",
  "presence.update",
  "document.update",
  "permission.changed",
  "protocol.error"
]);

const isRecord = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const isNonEmptyString = (value, max = 256) =>
  typeof value === "string" && value.trim().length > 0 && value.length <= max;

const isIsoDate = (value) =>
  typeof value === "string" &&
  !Number.isNaN(Date.parse(value)) &&
  new Date(value).toISOString() === value;

const payloadValidators = {
  "session.join": (p) =>
    isRecord(p) &&
    isNonEmptyString(p.participantId, 128) &&
    isNonEmptyString(p.displayName, 80),
  "session.leave": (p) =>
    isRecord(p) &&
    (p.reason === undefined || isNonEmptyString(p.reason, 240)),
  "session.closed": (p) =>
    isRecord(p) && isNonEmptyString(p.reason, 240),
  "presence.update": (p) =>
    isRecord(p) &&
    ["active", "idle", "focused"].includes(p.state) &&
    (p.cursor === undefined ||
      (isRecord(p.cursor) &&
        isNonEmptyString(p.cursor.documentUri, 2048) &&
        Number.isInteger(p.cursor.line) && p.cursor.line >= 0 &&
        Number.isInteger(p.cursor.character) && p.cursor.character >= 0)),
  "document.update": (p) =>
    isRecord(p) &&
    isNonEmptyString(p.documentUri, 2048) &&
    typeof p.updateBase64 === "string" &&
    p.updateBase64.length > 0 &&
    p.updateBase64.length <= 1_000_000 &&
    /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(p.updateBase64) &&
    Number.isSafeInteger(p.clientSequence) && p.clientSequence >= 0,
  "permission.changed": (p) =>
    isRecord(p) &&
    isNonEmptyString(p.participantId, 128) &&
    ["editor", "viewer"].includes(p.role),
  "protocol.error": (p) =>
    isRecord(p) &&
    isNonEmptyString(p.code, 80) &&
    isNonEmptyString(p.message, 240)
};

export function validateEnvelope(value) {
  const errors = [];
  if (!isRecord(value)) {
    return { valid: false, errors: ["Envelope must be an object."] };
  }

  if (value.protocolVersion !== PROTOCOL_VERSION) errors.push("Unsupported protocolVersion.");
  if (!isNonEmptyString(value.messageId, 128)) errors.push("messageId is required.");
  if (!isNonEmptyString(value.sessionId, 128)) errors.push("sessionId is required.");
  if (!isNonEmptyString(value.senderId, 128)) errors.push("senderId is required.");
  if (!isIsoDate(value.sentAt)) errors.push("sentAt must be a canonical ISO-8601 timestamp.");
  if (!MESSAGE_TYPES.includes(value.type)) errors.push("Unknown message type.");
  else if (!payloadValidators[value.type](value.payload)) errors.push("Invalid payload for message type.");

  return { valid: errors.length === 0, errors };
}

export function createEnvelope({ type, sessionId, senderId, payload, messageId, sentAt }) {
  const envelope = {
    protocolVersion: PROTOCOL_VERSION,
    messageId: messageId ?? globalThis.crypto?.randomUUID?.(),
    sessionId,
    senderId,
    sentAt: sentAt ?? new Date().toISOString(),
    type,
    payload
  };

  if (!envelope.messageId) {
    throw new Error("A messageId must be provided when crypto.randomUUID is unavailable.");
  }

  const result = validateEnvelope(envelope);
  if (!result.valid) throw new TypeError(result.errors.join(" "));
  return Object.freeze(envelope);
}
