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


/**
 * Host-owned in-memory capability registry.
 *
 * The registry never accepts caller-supplied grant objects or consent assertions.
 * A grant is created only after the host-provided local approval callback resolves
 * to true, and participant role is re-resolved for every use. This remains policy
 * infrastructure; it does not execute OS operations.
 */
export class LocalCapabilityAuthority {
  #sessionId;
  #hostParticipantId;
  #resolveParticipantRole;
  #promptForConsent;
  #now;
  #grants = new Map();
  #audit = [];
  #emergencyStopped = false;
  #emergencyStopGeneration = 0;

  constructor({
    sessionId,
    hostParticipantId,
    resolveParticipantRole,
    promptForConsent,
    now = () => Date.now()
  }) {
    requireIdentifier(sessionId, "sessionId");
    requireIdentifier(hostParticipantId, "hostParticipantId");
    if (typeof resolveParticipantRole !== "function") {
      throw new TypeError("resolveParticipantRole must be a trusted local callback.");
    }
    if (typeof promptForConsent !== "function") {
      throw new TypeError("promptForConsent must present a local host approval UI.");
    }
    if (typeof now !== "function") throw new TypeError("now must be a function.");
    this.#sessionId = sessionId;
    this.#hostParticipantId = hostParticipantId;
    this.#resolveParticipantRole = resolveParticipantRole;
    this.#promptForConsent = promptForConsent;
    this.#now = now;
  }

  #assertHost(actorParticipantId) {
    if (actorParticipantId !== this.#hostParticipantId) {
      throw new CapabilityAuthorizationError("HOST_APPROVAL_REQUIRED", "Only the local host can perform this action.");
    }
  }

  #record(action, grant, actorParticipantId, reasonCode) {
    this.#audit.push(createCapabilityAuditEvent({
      action,
      sessionId: this.#sessionId,
      ...(grant ? {
        grantId: grant.id,
        capability: grant.capability,
        resourceId: grant.resourceId
      } : {}),
      actorParticipantId,
      ...(reasonCode ? { reasonCode } : {})
    }, this.#now()));
    if (this.#audit.length > 10_000) this.#audit.shift();
  }

  async requestGrant(input) {
    if (this.#emergencyStopped) {
      throw new CapabilityAuthorizationError("EMERGENCY_STOP", "Local capability authority is emergency-stopped.");
    }
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new TypeError("Capability request must be an object.");
    }
    const allowedKeys = new Set([
      "requesterParticipantId", "capability", "resourceId", "actions", "ttlMs"
    ]);
    if (Object.keys(input).some((key) => !allowedKeys.has(key))) {
      throw new TypeError("Remote capability requests cannot supply host identity, consent, grants, or arbitrary metadata.");
    }
    const { requesterParticipantId, capability, resourceId, actions, ttlMs = 15 * 60 * 1000 } = input;
    requireIdentifier(requesterParticipantId, "requesterParticipantId");
    requireIdentifier(resourceId, "resourceId");
    if (!CAPABILITY_ACTIONS[capability]) throw new TypeError("Unsupported capability.");
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > MAX_GRANT_TTL_MS) {
      throw new RangeError("Capability grants must expire within one hour.");
    }
    const allowedActions = CAPABILITY_ACTIONS[capability];
    if (!Array.isArray(actions) || actions.length < 1 || actions.length > allowedActions.length ||
        new Set(actions).size !== actions.length || actions.some((action) => !allowedActions.includes(action))) {
      throw new TypeError("Capability actions must be a non-empty, unique subset of the capability's allowed actions.");
    }
    const now = this.#now();
    if (!Number.isFinite(now)) throw new TypeError("now must return a finite timestamp.");

    const role = await this.#resolveParticipantRole(requesterParticipantId);
    if (role !== "editor") {
      throw new CapabilityAuthorizationError("ROLE_NOT_ALLOWED", "Only an active editor can request a local capability.");
    }
    const expiry = now + ttlMs;
    const approval = await this.#promptForConsent(Object.freeze({
      sessionId: this.#sessionId,
      hostParticipantId: this.#hostParticipantId,
      requesterParticipantId,
      capability,
      resourceId,
      actions: Object.freeze([...actions]),
      expiresAt: new Date(expiry).toISOString()
    }));
    if (this.#emergencyStopped) {
      throw new CapabilityAuthorizationError("EMERGENCY_STOP", "Local capability authority was stopped while approval was pending.");
    }
    const currentRole = await this.#resolveParticipantRole(requesterParticipantId);
    if (this.#emergencyStopped) {
      throw new CapabilityAuthorizationError("EMERGENCY_STOP", "Local capability authority was stopped while approval was pending.");
    }
    if (currentRole !== "editor") {
      throw new CapabilityAuthorizationError("ROLE_NOT_ALLOWED", "The participant is no longer an active editor.");
    }
    if (approval !== true) {
      this.#record("denied", null, this.#hostParticipantId, "local-user-denied");
      throw new CapabilityAuthorizationError("LOCAL_CONSENT_REQUIRED", "The local host did not approve this capability.");
    }
    const approvedAt = this.#now();
    if (!Number.isFinite(approvedAt)) throw new TypeError("now must return a finite timestamp.");
    if (expiry <= approvedAt) {
      this.#record("denied", null, this.#hostParticipantId, "expired");
      throw new CapabilityAuthorizationError(
        "GRANT_EXPIRED", "The requested capability expired before local approval completed."
      );
    }

    const grant = createCapabilityGrant({
      sessionId: this.#sessionId,
      hostParticipantId: this.#hostParticipantId,
      requestedByParticipantId: requesterParticipantId,
      granteeParticipantId: requesterParticipantId,
      granteeRole: currentRole,
      grantedByParticipantId: this.#hostParticipantId,
      approvedByParticipantId: this.#hostParticipantId,
      localConsent: true,
      capability,
      resourceId,
      actions,
      expiresAt: new Date(expiry).toISOString()
    }, approvedAt);
    this.#grants.set(grant.id, grant);
    this.#record("granted", grant, this.#hostParticipantId, "local-user-approved");
    return grant;
  }

  async authorize({ grantId, participantId, capability, resourceId, action }) {
    requireIdentifier(grantId, "grantId");
    requireIdentifier(participantId, "participantId");
    const grant = this.#grants.get(grantId);
    if (!grant) {
      throw new CapabilityAuthorizationError("GRANT_NOT_FOUND", "Capability grant is not present in the host registry.");
    }
    if (this.#emergencyStopped) {
      throw new CapabilityAuthorizationError("EMERGENCY_STOP", "Local capability authority is emergency-stopped.");
    }
    const role = await this.#resolveParticipantRole(participantId);
    if (this.#emergencyStopped) {
      throw new CapabilityAuthorizationError("EMERGENCY_STOP", "Local capability authority is emergency-stopped.");
    }
    const currentGrant = this.#grants.get(grantId);
    if (!currentGrant || currentGrant.status !== "active") {
      throw new CapabilityAuthorizationError("GRANT_INACTIVE", "Capability grant was revoked during authorization.");
    }
    if (role !== "editor") {
      const revoked = revokeCapabilityGrant(currentGrant, {
        hostParticipantId: this.#hostParticipantId,
        revokedByParticipantId: this.#hostParticipantId,
        reasonCode: "role-changed"
      }, this.#now());
      this.#grants.set(grantId, revoked);
      this.#record("revoked", revoked, this.#hostParticipantId, "role-changed");
      throw new CapabilityAuthorizationError("ROLE_NOT_ALLOWED", "The participant is no longer an active editor.");
    }
    try {
      authorizeCapabilityAction(currentGrant, {
        sessionId: this.#sessionId,
        participantId,
        capability,
        resourceId,
        action
      }, this.#now());
    } catch (error) {
      this.#record("denied", currentGrant, participantId,
        error.code === "GRANT_EXPIRED" ? "expired" : "authorization-failed");
      if (error.code === "GRANT_EXPIRED" && currentGrant.status === "active") {
        this.#grants.set(grantId, revokeCapabilityGrant(currentGrant, {
          hostParticipantId: this.#hostParticipantId,
          revokedByParticipantId: this.#hostParticipantId,
          reasonCode: "expired"
        }, this.#now()));
      }
      throw error;
    }
    this.#record("used", currentGrant, participantId);
    return true;
  }

  revoke({ grantId, actorParticipantId, reasonCode = "host-revoked" }) {
    this.#assertHost(actorParticipantId);
    if (reasonCode !== "host-revoked") throw new TypeError("Manual revocation must use the host-revoked reason code.");
    requireIdentifier(grantId, "grantId");
    const grant = this.#grants.get(grantId);
    if (!grant || grant.status !== "active") return false;
    const revoked = revokeCapabilityGrant(grant, {
      hostParticipantId: this.#hostParticipantId,
      revokedByParticipantId: actorParticipantId,
      reasonCode
    }, this.#now());
    this.#grants.set(grantId, revoked);
    this.#record("revoked", revoked, actorParticipantId, reasonCode);
    return true;
  }

  revokeParticipant({ participantId, actorParticipantId, reasonCode = "participant-left" }) {
    this.#assertHost(actorParticipantId);
    if (!["participant-left", "role-changed"].includes(reasonCode)) {
      throw new TypeError("Participant cleanup requires participant-left or role-changed.");
    }
    requireIdentifier(participantId, "participantId");
    let count = 0;
    for (const [grantId, grant] of this.#grants) {
      if (grant.granteeParticipantId !== participantId || grant.status !== "active") continue;
      const revoked = revokeCapabilityGrant(grant, {
        hostParticipantId: this.#hostParticipantId,
        revokedByParticipantId: actorParticipantId,
        reasonCode
      }, this.#now());
      this.#grants.set(grantId, revoked);
      this.#record("revoked", revoked, actorParticipantId, reasonCode);
      count += 1;
    }
    return count;
  }

  revokeSession({ actorParticipantId, reasonCode = "session-ended" }) {
    this.#assertHost(actorParticipantId);
    if (!["session-ended", "host-revoked"].includes(reasonCode)) {
      throw new TypeError("Session cleanup requires session-ended or host-revoked.");
    }
    let count = 0;
    for (const [grantId, grant] of this.#grants) {
      if (grant.status !== "active") continue;
      const revoked = revokeCapabilityGrant(grant, {
        hostParticipantId: this.#hostParticipantId,
        revokedByParticipantId: actorParticipantId,
        reasonCode
      }, this.#now());
      this.#grants.set(grantId, revoked);
      this.#record("revoked", revoked, actorParticipantId, reasonCode);
      count += 1;
    }
    return count;
  }

  async emergencyStop({ actorParticipantId }) {
    this.#assertHost(actorParticipantId);
    this.#emergencyStopGeneration += 1;
    this.#emergencyStopped = true;
    this.revokeSession({ actorParticipantId, reasonCode: "host-revoked" });
    return true;
  }

  async resetEmergencyStop({ actorParticipantId }) {
    this.#assertHost(actorParticipantId);
    const generation = this.#emergencyStopGeneration;
    const approved = await this.#promptForConsent(Object.freeze({
      sessionId: this.#sessionId,
      hostParticipantId: this.#hostParticipantId,
      action: "reset-emergency-stop"
    }));
    if (generation !== this.#emergencyStopGeneration || !this.#emergencyStopped) {
      throw new CapabilityAuthorizationError(
        "EMERGENCY_STOP", "Emergency-stop state changed while reset approval was pending."
      );
    }
    if (approved !== true) {
      throw new CapabilityAuthorizationError("LOCAL_CONSENT_REQUIRED", "The local host did not approve restarting capabilities.");
    }
    this.#emergencyStopped = false;
    return true;
  }

  getActiveGrants() {
    const now = this.#now();
    return Object.freeze([...this.#grants.values()].filter((grant) =>
      grant.status === "active" && Date.parse(grant.expiresAt) > now
    ));
  }

  getAuditEvents() {
    return Object.freeze([...this.#audit]);
  }

  get emergencyStopped() {
    return this.#emergencyStopped;
  }
}
