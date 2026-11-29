import { randomUUID } from "node:crypto";

export const CAPABILITY_ACTIONS = Object.freeze({
  "workspace.file": Object.freeze(["read", "write"]),
  "terminal.session": Object.freeze(["start", "input", "resize", "readOutput", "terminate"]),
  "port.forward": Object.freeze(["open", "connect", "disconnect", "close"]),
  "debug.session": Object.freeze(["attach", "inspect", "pause", "continue", "step", "detach"]),
  "process.inspect": Object.freeze(["list", "inspect"])
});

export const MAX_GRANT_TTL_MS = 60 * 60 * 1000;

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const AUDIT_ACTIONS = new Set(["granted", "revoked", "used", "denied"]);
const REASON_CODES = new Set([
  "local-user-approved",
  "local-user-denied",
  "expired",
  "session-ended",
  "participant-left",
  "role-changed",
  "host-revoked",
  "authorization-failed"
]);

export class CapabilityAuthorizationError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "CapabilityAuthorizationError";
    this.code = code;
  }
}

function requireIdentifier(value, field) {
  if (typeof value !== "string" || !IDENTIFIER.test(value)) {
    throw new TypeError(`${field} must be a safe identifier.`);
  }
}

function requireTimestamp(value, field) {
  const timestamp = typeof value === "number" ? value : Date.parse(value);
  if (!Number.isFinite(timestamp)) throw new TypeError(`${field} must be a valid timestamp.`);
  return timestamp;
}

function freezeGrant(value) {
  return Object.freeze({ ...value, actions: Object.freeze([...value.actions]) });
}

/**
 * Create a short-lived capability grant after explicit approval on the host.
 * This is policy data only; it does not execute commands or access local resources.
 */
export function createCapabilityGrant(input, now = Date.now()) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("Capability grant input must be an object.");
  }
  const allowedInputKeys = new Set([
    "sessionId", "hostParticipantId", "requestedByParticipantId", "granteeParticipantId",
    "granteeRole", "grantedByParticipantId", "approvedByParticipantId", "localConsent",
    "capability", "resourceId", "actions", "expiresAt"
  ]);
  if (Object.keys(input).some((key) => !allowedInputKeys.has(key))) {
    throw new TypeError("Capability grants do not accept arbitrary metadata.");
  }
  const {
    sessionId, hostParticipantId, requestedByParticipantId, granteeParticipantId,
    granteeRole, grantedByParticipantId, approvedByParticipantId, localConsent,
    capability, resourceId, actions, expiresAt
  } = input;

  requireIdentifier(sessionId, "sessionId");
  requireIdentifier(hostParticipantId, "hostParticipantId");
  requireIdentifier(requestedByParticipantId, "requestedByParticipantId");
  requireIdentifier(granteeParticipantId, "granteeParticipantId");
  requireIdentifier(resourceId, "resourceId");

  if (granteeParticipantId === hostParticipantId || requestedByParticipantId !== granteeParticipantId) {
    throw new CapabilityAuthorizationError("INVALID_GRANTEE", "The capability grantee must be the requesting remote participant.");
  }
  if (granteeRole !== "editor") {
    throw new CapabilityAuthorizationError("ROLE_NOT_ALLOWED", "Only editor participants can receive local capabilities.");
  }
  if (grantedByParticipantId !== hostParticipantId || approvedByParticipantId !== hostParticipantId || localConsent !== true) {
    throw new CapabilityAuthorizationError("LOCAL_CONSENT_REQUIRED", "The local host must explicitly approve the capability on this machine.");
  }
  const allowedActions = CAPABILITY_ACTIONS[capability];
  if (!allowedActions) throw new TypeError("Unsupported capability.");
  if (!Array.isArray(actions) || actions.length < 1 || actions.length > allowedActions.length ||
      new Set(actions).size !== actions.length || actions.some((action) => !allowedActions.includes(action))) {
    throw new TypeError("Capability actions must be a non-empty, unique subset of the capability's allowed actions.");
  }

  const expiry = requireTimestamp(expiresAt, "expiresAt");
  if (!Number.isFinite(now) || expiry <= now || expiry - now > MAX_GRANT_TTL_MS) {
    throw new RangeError("Capability grants must expire within one hour.");
  }

  return freezeGrant({
    id: randomUUID(),
    sessionId,
    hostParticipantId,
    granteeParticipantId,
    capability,
    resourceId,
    actions,
    status: "active",
    grantedAt: new Date(now).toISOString(),
    expiresAt: new Date(expiry).toISOString(),
    consentedByParticipantId: hostParticipantId
  });
}

export function authorizeCapabilityAction(grant, request, now = Date.now()) {
  if (!Number.isFinite(now)) throw new TypeError("now must be a finite timestamp.");
  if (!grant || grant.status !== "active") {
    throw new CapabilityAuthorizationError("GRANT_INACTIVE", "Capability grant is not active.");
  }
  const expiry = Date.parse(grant.expiresAt);
  if (!Number.isFinite(expiry) || expiry <= now) {
    throw new CapabilityAuthorizationError("GRANT_EXPIRED", "Capability grant has expired.");
  }
  if (!request || request.sessionId !== grant.sessionId ||
      request.participantId !== grant.granteeParticipantId ||
      request.capability !== grant.capability ||
      request.resourceId !== grant.resourceId) {
    throw new CapabilityAuthorizationError("SCOPE_MISMATCH", "Capability request does not match the grant scope.");
  }
  if (!grant.actions.includes(request.action)) {
    throw new CapabilityAuthorizationError("ACTION_NOT_GRANTED", "Requested action is not included in the grant.");
  }
  return true;
}

export function revokeCapabilityGrant(grant, {
  revokedByParticipantId,
  hostParticipantId,
  reasonCode = "host-revoked"
}, now = Date.now()) {
  if (!Number.isFinite(now)) throw new TypeError("now must be a finite timestamp.");
  if (!grant || grant.status !== "active") {
    throw new CapabilityAuthorizationError("GRANT_INACTIVE", "Only an active capability grant can be revoked.");
  }
  if (hostParticipantId !== grant.hostParticipantId || revokedByParticipantId !== grant.hostParticipantId) {
    throw new CapabilityAuthorizationError("HOST_APPROVAL_REQUIRED", "Only the local host can revoke this capability grant.");
  }
  if (!REASON_CODES.has(reasonCode)) throw new TypeError("Invalid capability revocation reason code.");
  return Object.freeze({
    ...grant,
    status: "revoked",
    revokedAt: new Date(now).toISOString(),
    revocationReasonCode: reasonCode
  });
}

/**
 * Audit records intentionally accept only structured identifiers and reason codes.
 * Callers cannot attach shell commands, environment variables, tokens, or free-form secrets.
 */
export function createCapabilityAuditEvent(input, now = Date.now()) {
  if (!Number.isFinite(now)) throw new TypeError("now must be a finite timestamp.");
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("Capability audit input must be an object.");
  }
  const allowedKeys = new Set([
    "action", "sessionId", "grantId", "actorParticipantId",
    "capability", "resourceId", "reasonCode"
  ]);
  if (Object.keys(input).some((key) => !allowedKeys.has(key))) {
    throw new TypeError("Capability audit events do not accept arbitrary metadata.");
  }
  const { action, sessionId, grantId, actorParticipantId, capability, resourceId, reasonCode } = input;
  if (!AUDIT_ACTIONS.has(action)) throw new TypeError("Invalid capability audit action.");
  requireIdentifier(sessionId, "sessionId");
  requireIdentifier(actorParticipantId, "actorParticipantId");
  if (grantId !== undefined) requireIdentifier(grantId, "grantId");
  if (resourceId !== undefined) requireIdentifier(resourceId, "resourceId");
  if (capability !== undefined && !CAPABILITY_ACTIONS[capability]) throw new TypeError("Invalid capability audit capability.");
  if (reasonCode !== undefined && !REASON_CODES.has(reasonCode)) throw new TypeError("Invalid capability audit reason code.");
  return Object.freeze({
    id: randomUUID(),
    action,
    sessionId,
    ...(grantId ? { grantId } : {}),
    actorParticipantId,
    ...(capability ? { capability } : {}),
    ...(resourceId ? { resourceId } : {}),
    ...(reasonCode ? { reasonCode } : {}),
    occurredAt: new Date(now).toISOString()
  });
}
