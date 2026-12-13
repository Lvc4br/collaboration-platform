# Invitation Credential Lifecycle

**Status:** Implemented on the current feature branch; not merged or released.  
**Scope:** Session invitation credentials only. This document preserves the original design rationale; the implementation summary below is authoritative for current behavior.

## Context

A session invitation is a bearer credential. The original proposal below was written before invitation expiry, owner-controlled rotation, and explicit revocation were implemented. Those controls now exist on the current feature branch. Anyone who obtains the invitation can attempt to join as a viewer.

Session access credentials and invitation credentials have different purposes and must retain separate lifecycles. The access/refresh-token proposal in [Session Credential Lifecycle](./session-credential-lifecycle.md) does not replace invitation controls.

## Goals

- Bound the useful lifetime of every invitation.
- Let only the authenticated session owner rotate or revoke the invitation.
- Ensure a rotated or revoked invitation cannot be used on any server gateway.
- Preserve the existing rule that invitations grant viewer access only.
- Keep raw invitation secrets out of persistent storage, logs, telemetry, and error messages.
- Make join-versus-rotate races deterministic and safe.
- Support both in-memory development and PostgreSQL deployments.

## Proposed behavior

### Creation

- Generate invitations with a cryptographically secure random generator and at least 256 bits of entropy.
- Persist only a SHA-256 hash of the invitation.
- Set an explicit `expires_at` at creation. Proposed default lifetime: 24 hours.
- Make the lifetime configurable by the server operator within a bounded range (proposed 5 minutes to 7 days); reject invalid configuration at startup.
- Return the raw invitation exactly once to the owner and return its expiry timestamp. Never return the stored hash.
- Do not silently create a non-expiring invitation if configuration is missing or invalid.

### Rotation

- Add an owner-authenticated rotation operation for an active session.
- Generate a new random invitation and atomically replace the existing hash and expiry.
- The previous invitation becomes invalid as part of the same transaction.
- Return the new raw invitation once, plus its expiry timestamp.
- A rotation request must be idempotency-aware at the client boundary: if the response is lost, the client must request another rotation rather than assume the old raw secret can be recovered.

### Revocation

- Add an owner-authenticated operation to revoke the current invitation without replacing it.
- Revocation must be persisted and immediately visible to all gateways through the shared repository.
- A revoked invitation cannot be restored; the owner must explicitly rotate to issue a new one.
- Closing a session revokes its invitation as part of the existing session-close transaction.

### Join validation and concurrency

- Join must verify that the session is active, the invitation hash matches, the invitation is not revoked, and the expiry is strictly later than the database's current time.
- PostgreSQL join and rotation/revocation must lock the same invitation/session row in a transaction. This makes the race serializable: either the join commits against the still-valid invitation before rotation/revocation, or it observes the new/revoked/expired state and fails.
- Use database time for PostgreSQL expiry checks, not an application-server clock.
- In-memory behavior must use an injected clock in tests so expiry boundaries are deterministic.
- Do not disclose whether a session exists, an invitation is wrong, expired, or revoked. Return the same generic join failure to reduce enumeration.
- Keep join rate limiting and bounded request-body validation. Add abuse tests for repeated invalid invitation attempts.

## API proposal

- `POST /v1/sessions/:sessionId/invitation/rotate`: authenticated owner only; returns the new invitation and `expiresAt`.
- `DELETE /v1/sessions/:sessionId/invitation`: authenticated owner only; revokes the current invitation and returns a non-secret status.
- Session creation continues to return the initial invitation once, now with `inviteExpiresAt`.

Both operations must use the existing bearer-authentication path, verify the actor's current owner role from the repository, and be rate-limited. Viewers and editors receive a generic authorization failure. The API must never accept a caller-supplied actor/owner identifier as proof of authority.

## Persistence proposal

Extend the invitation record with:
- `expires_at TIMESTAMPTZ NOT NULL`
- `revoked_at TIMESTAMPTZ NULL`

Keep one active invitation record per session for the initial implementation. Rotation updates the hash and expiry atomically and clears `revoked_at`; explicit revocation sets `revoked_at`. A later audit/event model may retain historical invitation generations, but that is not required to enforce current validity.

The in-memory repository must mirror these semantics. Repository methods must accept the authenticated actor participant ID and enforce owner role internally; authorization must not live only in HTTP handlers.

## VS Code experience

- Session creation copies the initial invitation and clearly displays its expiry.
- Add an owner-only **Copy new invitation** command that rotates the invitation before copying it.
- Add an owner-only **Revoke invitation** command with explicit confirmation.
- Do not store the raw invitation in workspace settings, global state, logs, or extension output. Clipboard use must be explicit and the owner should be told that rotating invalidates the previous link.
- Joining remains a paste-invitation flow and must surface a clear expired/revoked message without exposing internal details.

## Required tests before implementation is considered complete

- Initial invitation is stored hashed and has a finite expiry.
- Valid invitation can join as viewer before expiry.
- Expired and revoked invitations cannot join.
- Rotation invalidates the previous invitation and the new one works.
- Revocation is owner-only; editor/viewer attempts fail.
- A participant cannot rotate or revoke another session's invitation.
- Join racing rotation/revocation has deterministic transaction semantics.
- PostgreSQL multi-gateway join observes rotation/revocation immediately.
- Session close revokes invitation.
- Rate limits, malformed bodies, error responses, and logs do not leak raw invitation secrets.
- Extension commands are localized, owner-gated, and do not persist the raw secret.

## Rollout and compatibility

Ship the schema migration before enabling new API behavior. Existing invitation rows must receive a finite expiry during migration using a conservative, documented cutoff; do not leave legacy rows immortal. The rollout must fail closed if a legacy row cannot be assigned a valid expiry. Update server, persistence adapters, tests, extension, and docs in one coordinated feature line. Keep the feature unavailable until both server and extension are updated.

This proposal is not a substitute for access-token expiry/refresh, account identity, local consent authority, or production security review.


## Current implementation on the feature branch

- Invitation tokens are high-entropy bearer secrets; persistence stores only SHA-256 hashes.
- Invitations have a finite expiry (24-hour default, configurable from 5 minutes to 7 days) and database-time validation in PostgreSQL mode.
- Only the authenticated owner can rotate or revoke an invitation. Rotation invalidates the previous token; revocation prevents future joins.
- Session close revokes invitation access as part of the session lifecycle.
- In-memory and PostgreSQL repositories implement the same semantics, with PostgreSQL concurrency/integration coverage in the feature branch.
- The VS Code extension provides owner-only rotation and revocation commands, expiry display, and localized UI.

The historical proposal and acceptance checklist below document the original design. The current branch still requires a fresh full test run and two-gateway PostgreSQL validation on the exact release candidate before this feature can be considered production-accepted. The branch has not been merged or released.
