# Session credential lifecycle

**Status:** Implemented on the feature branch chain in PRs #80 and #81; not merged or released.  
**Date:** 2026-12-04  
**Scope:** Session access credentials used by the HTTP API and realtime WebSocket transport.

## Context

The server currently issues cryptographically random bearer access tokens and stores only their SHA-256 hashes. A token is revoked when its participant leaves or the owner closes the session, but it has no time-based expiry. The same access token authenticates HTTP and WebSocket connections. The VS Code extension stores it in SecretStorage.

Adding an expiry timestamp without a renewal protocol would turn a bounded credential into forced session loss. A safe change must cover persistence, HTTP, WebSocket, client storage, reconnect behavior, concurrency, and revocation together.

## Goals

- Bound the lifetime of credentials presented on every request and realtime authorization check.
- Allow an active participant to renew access without reusing the invitation token or rejoining.
- Make refresh-token rotation atomic and detect reuse of a previously rotated token.
- Preserve immediate revocation on participant leave, owner session close, and security revocation.
- Keep raw credentials out of persistence, logs, telemetry, URLs, and errors.
- Support multiple gateways sharing authoritative PostgreSQL credential state.
- Make renewal and WebSocket reconnect safe under concurrency and transient network failures.

## Implemented credential model

Each participant has one revocable credential family:

1. **Access token:** opaque high-entropy bearer token. When short-expiry enforcement is enabled, the default lifetime is 10 minutes. During the compatibility rollout, the default feature flag is off and access tokens use the 90-day absolute refresh-family lifetime. Only the SHA-256 hash is stored. It authenticates HTTP and WebSocket handshakes and is checked for expiry/revocation at each authorization lookup.
2. **Refresh token:** independently generated high-entropy opaque bearer token, longer-lived but bounded (initial target: 30 days inactivity, 90 days absolute family lifetime). Only its hash is stored. It is accepted only by the refresh endpoint, never by ordinary APIs or WebSocket upgrades.
3. **Credential family:** server-side record tied to exactly one session participant, with creation time, last rotation time, inactivity expiry, absolute expiry, revocation time/reason, and monotonically increasing generation.
4. **Rotation:** each successful refresh consumes the presented refresh token and atomically issues a new access/refresh pair. The old refresh hash becomes unusable in the same transaction that stores the replacement.
5. **Reuse detection:** presentation of a consumed refresh token revokes the credential family and its active access credential. The participant must explicitly rejoin with a valid invitation or obtain a new invitation from the owner. Never silently accept an old token to mask races.

The 10-minute access lifetime is enforced only when COLLABORATION_CREDENTIAL_REFRESH_ENABLED=true. The flag defaults to false so an older extension can continue during the compatibility rollout; enable it only after all participant machines run a compatible refresh-capable extension. The 30-day inactivity and 90-day absolute family lifetimes are the server defaults. Configuration is centralized, bounded, and covered by tests. Account-backed identity may later require a different policy.

Invitation tokens are a separate credential class. They are never accepted by the refresh endpoint. The invitation lifecycle is implemented separately in PRs #78 and #79: invitations have finite expiry, owner-controlled rotation/revocation, and PostgreSQL join/rotation serialization. Do not imply that access-token expiry secures invitations.

## Persistence and transaction requirements

- Add a migration for credential families and refresh-token hashes; never store raw token material.
- Enforce unique token hashes and foreign-key ownership to the participant.
- Use database time for expiry comparisons to avoid gateway clock skew.
- Refresh must lock the credential family and presented refresh-token record, or use equivalent compare-and-swap, in one transaction.
- The transaction rejects expired/revoked families, consumes exactly one generation, creates the next generation, and updates inactivity expiry atomically.
- Reuse detection revokes the family and all its access credentials before returning an authentication failure.
- Participant leave and owner session close revoke the family and remove access/refresh credentials in the same transaction as existing cleanup.
- In-memory and PostgreSQL repositories must implement equivalent semantics.
- Expiry cleanup must be bounded and must not be required for authorization correctness.

## HTTP and realtime behavior

- Add a dedicated authenticated refresh endpoint. It accepts only the refresh credential, applies strict body limits and rate limits, and returns a new access/refresh pair with no-store headers.
- Access-token authentication rejects expired, revoked, or unknown credentials uniformly.
- WebSocket upgrade uses only an access token. Realtime authorization checkpoints revalidate identity; expired credentials close the connection with an authentication-related close reason.
- The extension refreshes before access expiry with a safety margin, serializes refresh operations, and persists the rotated pair in SecretStorage before reconnecting.
- On ambiguous network failure, the client must not blindly replay the old refresh token. Retry only when the server establishes that rotation did not commit; otherwise require explicit recovery/rejoin.
- If refresh fails due to expiry or revocation, stop reconnect loops, clear local credentials, explain that the participant must rejoin, and preserve unsent local document updates for reconciliation.
- Role changes do not rotate credentials; authorization remains server-authoritative.

## Concurrency and failure cases

Tests must cover simultaneous refresh attempts, duplicate HTTP requests, process/network failure before and after commit, two gateways racing on one refresh token, leave racing with refresh, owner close racing with refresh, and refresh while a WebSocket reconnects. Exactly one rotation may commit.

A losing concurrent request must not accidentally revoke a newly issued family unless it is demonstrably reuse of a previously consumed token from a distinct request context. Define and test a narrow concurrency strategy, such as bounded idempotency keyed by a client-generated refresh operation ID, without returning credentials to an unrelated caller.

## Client storage and secret handling

- Store access and refresh tokens only in VS Code SecretStorage; never use workspace settings, globalState, logs, telemetry, command arguments, URLs, or clipboard.
- Replace the stored pair atomically from the extension's perspective. If storage cannot persist the new pair, stop using the old pair and require recovery.
- Clear both tokens on leave, sign-out, unrecoverable refresh failure, and session close.
- Never include credentials in crash reports or diagnostic output.

## Migration and rollout

- Existing sessions have no refresh credential. Migration must not fabricate refresh tokens or make old tokens appear renewed.
- Choose an explicit compatibility policy: require existing participants to rejoin after deployment, or use a short bounded transition window with a clear sunset. Never leave legacy tokens indefinitely valid.
- Gate the feature until both server and extension support refresh. Mixed-version behavior across gateways must fail closed and be documented.
- Roll out schema and server support with COLLABORATION_CREDENTIAL_REFRESH_ENABLED=false, deploy the refresh-capable extension to every participant, then explicitly enable short access-token expiry. Never enable expiry while any client cannot refresh.

## Required implementation sequence

1. Add repository contracts and domain tests for credential families, expiry, rotation, revocation, and reuse detection. (Implemented on the feature branch.)
2. Add PostgreSQL migration and transactional repository implementation plus real multi-gateway race tests. (Implemented on the feature branch.)
3. Add refresh HTTP endpoint, rate limits, error semantics, and access-expiry enforcement. (Implemented on the feature branch; short access expiry remains opt-in.)
4. Integrate SecretStorage pair handling, serialized refresh, proactive renewal, and reconnect coordination in the VS Code extension. (Implemented on the feature branch.)
5. Add realtime expiry/revalidation tests, deployment compatibility tests, operational documentation, and security review. (Integration coverage and docs are in progress.)
6. Only after compatible extension versions are deployed, set COLLABORATION_CREDENTIAL_REFRESH_ENABLED=true to enforce the configured short access-token lifetime.

## Security invariants

- Refresh credentials never authenticate normal APIs or WebSockets.
- Access and refresh tokens are opaque, high entropy, and stored only as hashes server-side.
- No remote participant can create, approve, or mutate another participant's credential family.
- Every credential operation is scoped to the authenticated session participant.
- Revocation is authoritative across all gateways.
- Expiry is enforced at authorization time, not only by background cleanup.
- Refresh rotation and reuse detection are atomic.
- No credentials or credential hashes are exposed to clients, logs, or public audit payloads.

## Remaining validation

- Review the selected 10-minute access, 30-day inactivity, and 90-day absolute lifetime defaults through threat review and UX testing.
- Validate multi-window refresh coordination under real VS Code integration tests; the client shares an operation ID and credential pair in one SecretStorage value.
- Continue invitation join-abuse testing and operational review; expiry, owner rotation/revocation, and PostgreSQL serialization are implemented separately.
- Exercise recovery UX when a refresh family is revoked or expires; the extension requires rejoin and retains unsent local edits in memory for the same session.
- Publish minimum compatible extension/server versions and a deployment checklist before enabling short access-token expiry.

## References

- SECURITY.md — current credential limitation and security policy.
- docs/roadmap/README.md — implementation status and planned work.
