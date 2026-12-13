export const PROTOCOL_VERSION = 1;

export const MAX_DOCUMENT_UPDATE_BYTES = 64 * 1024;
export const MAX_STATE_VECTOR_BYTES = 64 * 1024;
export const MAX_DOCUMENT_TRANSFER_BYTES = 16 * 1024 * 1024;
export const MAX_DOCUMENT_TRANSFER_CHUNK_BYTES = 48 * 1024;
export const MAX_DOCUMENT_PATH_LENGTH = 2048;
export const MAX_TERMINAL_INPUT_BYTES = 4 * 1024;
export const MAX_TERMINAL_OUTPUT_BYTES = 24 * 1024;
export const MAX_TERMINAL_GRANT_TTL_MS = 60 * 60 * 1000;

export const MESSAGE_TYPES = Object.freeze([
  "session.join",
  "session.leave",
  "session.closed",
  "presence.update",
  "document.open",
  "document.sync.request",
  "document.sync.response",
  "document.update",
  "document.update.ack",
  "document.update.rejected",
  "document.awareness",
  "document.awareness.remove",
  "document.close",
  "document.transfer.start",
  "document.transfer.chunk",
  "document.transfer.complete",
  "document.transfer.ack",
  "document.transfer.abort",
  "permission.changed",
  "terminal.request",
  "terminal.grant",
  "terminal.deny",
  "terminal.input",
  "terminal.output",
  "terminal.resize",
  "terminal.close",
  "terminal.exit",
  "protocol.error"
]);

const isRecord = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const isNonEmptyString = (value, max = 256) =>
  typeof value === "string" && value.trim().length > 0 && value.length <= max;

const isSafeIdentifier = (value) =>
  isNonEmptyString(value, 128) && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value);

const isIsoDate = (value) =>
  typeof value === "string" &&
  !Number.isNaN(Date.parse(value)) &&
  new Date(value).toISOString() === value;

const isBase64WithinLimit = (value, maxBytes) => {
  if (typeof value !== "string" || value.length === 0) return false;
  const maxEncodedLength = Math.ceil(maxBytes / 3) * 4;
  if (value.length > maxEncodedLength) return false;
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    return false;
  }
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  return (value.length / 4) * 3 - padding <= maxBytes;
};

const isDocumentRef = (p) => isRecord(p) && isSafeIdentifier(p.documentId);
const isTransferId = (value) => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const isSha256 = (value) => typeof value === "string" && /^[a-f0-9]{64}$/i.test(value);
const hasOnlyKeys = (value, keys) => Object.keys(value).every((key) => keys.includes(key));
const TERMINAL_ACTIONS = Object.freeze(["start", "input", "resize", "readOutput", "terminate"]);
const isTerminalActions = (value, { min = 1, max = TERMINAL_ACTIONS.length } = {}) =>
  Array.isArray(value) && value.length >= min && value.length <= max &&
  new Set(value).size === value.length && value.every((action) => TERMINAL_ACTIONS.includes(action));
const isTerminalRef = (p) => isRecord(p) && isSafeIdentifier(p.terminalId);

const payloadValidators = {
  "session.join": (p) =>
    isRecord(p) &&
    isNonEmptyString(p.participantId, 128) &&
    isNonEmptyString(p.displayName, 80),
  "session.leave": (p) =>
    isRecord(p) &&
    (p.reason === undefined || isNonEmptyString(p.reason, 240)),
  "session.closed": (p) => isRecord(p) && isNonEmptyString(p.reason, 240),
  "presence.update": (p) =>
    isRecord(p) &&
    ["active", "idle", "focused"].includes(p.state) &&
    (p.cursor === undefined ||
      (isRecord(p.cursor) &&
        isNonEmptyString(p.cursor.documentUri, MAX_DOCUMENT_PATH_LENGTH) &&
        Number.isInteger(p.cursor.line) && p.cursor.line >= 0 &&
        Number.isInteger(p.cursor.character) && p.cursor.character >= 0)),
  "document.open": (p) =>
    isDocumentRef(p) &&
    (p.path === undefined || isNonEmptyString(p.path, MAX_DOCUMENT_PATH_LENGTH)),
  "document.sync.request": (p) =>
    isDocumentRef(p) &&
    isBase64WithinLimit(p.stateVectorBase64, MAX_STATE_VECTOR_BYTES),
  "document.sync.response": (p) =>
    isDocumentRef(p) &&
    isBase64WithinLimit(p.stateVectorBase64, MAX_STATE_VECTOR_BYTES) &&
    isBase64WithinLimit(p.updateBase64, MAX_DOCUMENT_UPDATE_BYTES),
  "document.update": (p) =>
    isDocumentRef(p) &&
    isBase64WithinLimit(p.updateBase64, MAX_DOCUMENT_UPDATE_BYTES) &&
    (p.operationId === undefined || isTransferId(p.operationId)) &&
    ((Number.isSafeInteger(p.clientSequence) && p.clientSequence >= 0 && p.serverSequence === undefined) ||
      (p.clientSequence === undefined && Number.isSafeInteger(p.serverSequence) && p.serverSequence >= 0)),
  "document.update.ack": (p) =>
    isDocumentRef(p) && isTransferId(p.operationId) &&
    Number.isSafeInteger(p.serverSequence) && p.serverSequence >= 0,
  "document.update.rejected": (p) =>
    isDocumentRef(p) && isTransferId(p.operationId) &&
    isNonEmptyString(p.code, 80) && isNonEmptyString(p.message, 240),
  "document.awareness": (p) =>
    isDocumentRef(p) &&
    isRecord(p.state) &&
    (p.state.cursor === undefined ||
      (isRecord(p.state.cursor) &&
        Number.isInteger(p.state.cursor.line) && p.state.cursor.line >= 0 &&
        Number.isInteger(p.state.cursor.character) && p.state.cursor.character >= 0)) &&
    (p.state.selection === undefined ||
      (isRecord(p.state.selection) &&
        Number.isInteger(p.state.selection.anchorLine) && p.state.selection.anchorLine >= 0 &&
        Number.isInteger(p.state.selection.anchorCharacter) && p.state.selection.anchorCharacter >= 0 &&
        Number.isInteger(p.state.selection.activeLine) && p.state.selection.activeLine >= 0 &&
        Number.isInteger(p.state.selection.activeCharacter) && p.state.selection.activeCharacter >= 0)) &&
    (p.state.relative === undefined ||
      (isRecord(p.state.relative) &&
        isBase64WithinLimit(p.state.relative.cursor, 256) &&
        isBase64WithinLimit(p.state.relative.anchor, 256) &&
        isBase64WithinLimit(p.state.relative.active, 256))),
  "document.awareness.remove": (p) => isDocumentRef(p) && isSafeIdentifier(p.participantId),
  "document.close": isDocumentRef,
  "document.transfer.start": (p) =>
    isDocumentRef(p) && isTransferId(p.transferId) &&
    Number.isSafeInteger(p.totalBytes) && p.totalBytes > 0 && p.totalBytes <= MAX_DOCUMENT_TRANSFER_BYTES &&
    Number.isSafeInteger(p.chunkSize) && p.chunkSize > 0 && p.chunkSize <= MAX_DOCUMENT_TRANSFER_CHUNK_BYTES &&
    isSha256(p.sha256) &&
    (p.syncStateVectorBase64 === undefined || isBase64WithinLimit(p.syncStateVectorBase64, MAX_STATE_VECTOR_BYTES)),
  "document.transfer.chunk": (p) =>
    isDocumentRef(p) && isTransferId(p.transferId) &&
    Number.isSafeInteger(p.chunkIndex) && p.chunkIndex >= 0 &&
    isBase64WithinLimit(p.dataBase64, MAX_DOCUMENT_TRANSFER_CHUNK_BYTES),
  "document.transfer.complete": (p) => isDocumentRef(p) && isTransferId(p.transferId),
  "document.transfer.ack": (p) => isDocumentRef(p) && isTransferId(p.transferId),
  "document.transfer.abort": (p) => isDocumentRef(p) && isTransferId(p.transferId),
  "permission.changed": (p) =>
    isRecord(p) &&
    isNonEmptyString(p.participantId, 128) &&
    ["editor", "viewer"].includes(p.role),
  "terminal.request": (p) =>
    isRecord(p) && hasOnlyKeys(p, ["requestId", "requestedActions", "requestedTtlMs"]) &&
    isTransferId(p.requestId) && isTerminalActions(p.requestedActions, { max: 4 }) &&
    Number.isSafeInteger(p.requestedTtlMs) &&
    p.requestedTtlMs >= 60_000 && p.requestedTtlMs <= MAX_TERMINAL_GRANT_TTL_MS,
  "terminal.grant": (p) =>
    isTerminalRef(p) && hasOnlyKeys(p, [
      "terminalId", "requestId", "grantId", "recipientParticipantId", "actions", "expiresAt"
    ]) &&
    isTransferId(p.requestId) && isTransferId(p.grantId) &&
    isSafeIdentifier(p.recipientParticipantId) && isTerminalActions(p.actions) && isIsoDate(p.expiresAt),
  "terminal.deny": (p) =>
    isRecord(p) && hasOnlyKeys(p, ["requestId", "recipientParticipantId", "reasonCode"]) &&
    isTransferId(p.requestId) && isSafeIdentifier(p.recipientParticipantId) &&
    ["host-denied", "request-expired", "not-available"].includes(p.reasonCode),
  "terminal.input": (p) =>
    isTerminalRef(p) && hasOnlyKeys(p, ["terminalId", "grantId", "dataBase64"]) &&
    isTransferId(p.grantId) && isBase64WithinLimit(p.dataBase64, MAX_TERMINAL_INPUT_BYTES),
  "terminal.output": (p) =>
    isTerminalRef(p) && hasOnlyKeys(p, [
      "terminalId", "recipientParticipantId", "sequence", "dataBase64"
    ]) &&
    isSafeIdentifier(p.recipientParticipantId) &&
    Number.isSafeInteger(p.sequence) && p.sequence >= 0 &&
    isBase64WithinLimit(p.dataBase64, MAX_TERMINAL_OUTPUT_BYTES),
  "terminal.resize": (p) =>
    isTerminalRef(p) && hasOnlyKeys(p, ["terminalId", "grantId", "cols", "rows"]) &&
    isTransferId(p.grantId) &&
    Number.isInteger(p.cols) && p.cols >= 1 && p.cols <= 500 &&
    Number.isInteger(p.rows) && p.rows >= 1 && p.rows <= 300,
  "terminal.close": (p) =>
    isTerminalRef(p) && hasOnlyKeys(p, [
      "terminalId", "grantId", "recipientParticipantId", "reasonCode"
    ]) &&
    (p.grantId === undefined || isTransferId(p.grantId)) &&
    (p.recipientParticipantId === undefined || isSafeIdentifier(p.recipientParticipantId)) &&
    ["host-closed", "participant-closed", "session-ended", "revoked"].includes(p.reasonCode),
  "terminal.exit": (p) =>
    isTerminalRef(p) && hasOnlyKeys(p, [
      "terminalId", "recipientParticipantId", "exitCode", "signal"
    ]) &&
    isSafeIdentifier(p.recipientParticipantId) &&
    (p.exitCode === undefined || Number.isInteger(p.exitCode)) &&
    (p.signal === undefined || isNonEmptyString(p.signal, 32)) &&
    (p.exitCode !== undefined || p.signal !== undefined),
  "protocol.error": (p) =>
    isRecord(p) && hasOnlyKeys(p, ["code", "message", "transferId", "operationId"]) &&
    isNonEmptyString(p.code, 80) &&
    isNonEmptyString(p.message, 240) &&
    (p.transferId === undefined || isTransferId(p.transferId)) &&
    (p.operationId === undefined || isTransferId(p.operationId)) &&
    !(p.transferId !== undefined && p.operationId !== undefined)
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
  else if (value.type === "document.update") {
    const isServerUpdate = value.senderId === "server";
    if (isServerUpdate !== (value.payload.serverSequence !== undefined)) {
      errors.push("document.update sequence field does not match its sender.");
    }
  }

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
