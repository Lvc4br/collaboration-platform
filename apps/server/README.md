# @collaboration-platform/server

Pre-alpha collaboration API and realtime gateway.

## Run locally

From the repository root:

```bash
npm install
npm run start --workspace @collaboration-platform/server
```

The server binds to `127.0.0.1:4317` by default in development. Set `PORT` to change the port and `HOST` to change the bind address. In production, the default host is `0.0.0.0`; keep the service behind a trusted HTTPS reverse proxy and do not expose an unreviewed deployment directly to the public internet.

## HTTP endpoints

- GET /health and /live — process liveness only; these remain available while PostgreSQL is down.
- GET /ready — dependency readiness; returns 503 when the PostgreSQL probe fails.
- POST /v1/sessions — create a session
- POST /v1/sessions/:id/join — join with an unexpired invitation token
- POST /v1/credentials/refresh — rotate a refresh token and issue a new access/refresh pair
- POST /v1/sessions/:id/invitation/rotate — owner rotates the invitation; returns the new secret once
- DELETE /v1/sessions/:id/invitation — owner revokes the current invitation
- GET /v1/sessions/:id — read session metadata with a bearer token
- PATCH /v1/sessions/:id/participants/:participantId — owner changes role to editor or viewer
- DELETE /v1/sessions/:id/participants/me — leave a session

## WebSocket endpoint

Connect to ws://127.0.0.1:4317/v1/realtime after creating or joining a session. Send the access token in the HTTP Upgrade Authorization: Bearer header; never put tokens in query strings.

The gateway authenticates each connection, sends a session.snapshot, and broadcasts session.join/session.leave transitions. In PostgreSQL mode, participant snapshots, activity, document awareness, rate limits, and connection admission are shared across gateway instances through per-connection leases, PostgreSQL notifications, and atomic database transactions. In memory mode, these contracts are shared only by gateways using the same in-memory repository instance.

Collaborative documents use Yjs with durable snapshot-plus-journal storage in PostgreSQL. Committed document updates are fanned out between gateways through PostgreSQL LISTEN/NOTIFY. The VS Code extension handles document synchronization and bounded reconnect.

## Persistence and deployment

Local development defaults to in-memory persistence. Production requires PostgreSQL and automatically applies pending numbered SQL migrations before the HTTP listener opens.

Important configuration:

- COLLABORATION_STORAGE=postgres in production
- DATABASE_URL or DATABASE_URL_FILE for the PostgreSQL connection
- DATABASE_POOL_MAX (3–100; default 10; reserves two dedicated notification clients)
- COLLABORATION_ALLOWED_ORIGINS for exact browser origins
- COLLABORATION_TERMINAL_ENABLED (default false; set true only for a trusted, controlled pilot after reviewing the host-execution warning)
- COLLABORATION_HTTP_SHUTDOWN_TIMEOUT_MS (100–120,000; default 10,000; after this grace period, remaining HTTP connections are force-closed during shutdown)
- COLLABORATION_MAX_PENDING_UPGRADES (1–1000; default 64)
- COLLABORATION_PRESENCE_LEASE_MS (10,000–600,000; default 90,000)
- COLLABORATION_INVITATION_LIFETIME_MS (300,000–604,800,000; default 86,400,000 / 24 hours)
- COLLABORATION_CREDENTIAL_REFRESH_ENABLED (default false during the compatibility rollout; set true only after every client is refresh-compatible)
- COLLABORATION_ACCESS_TOKEN_LIFETIME_MS (60,000–3,600,000; default 600,000 / 10 minutes when credential refresh is enabled; otherwise the effective access-token lifetime is the refresh-family absolute lifetime)
- COLLABORATION_REFRESH_IDLE_LIFETIME_MS (86,400,000–2,592,000,000; default 2,592,000,000 / 30 days)
- COLLABORATION_REFRESH_ABSOLUTE_LIFETIME_MS (at least the inactivity lifetime, up to 7,776,000,000 / 90 days; default 7,776,000,000)
- COLLABORATION_MAX_CONNECTIONS_PER_SESSION (1–1,000; default 32; cluster-wide in PostgreSQL mode)
- COLLABORATION_MAX_TOTAL_CONNECTIONS (1–5,000; default 500; cluster-wide in PostgreSQL mode)

During the compatibility rollout, `COLLABORATION_CREDENTIAL_REFRESH_ENABLED=false` means access credentials remain valid for the refresh family's absolute lifetime (90 days by default). The 10-minute access-token lifetime is enforced only when credential refresh is explicitly enabled. Do not enable it until every participant is using a compatible extension release.

Do not commit database credentials. Use a secret manager or deployment environment.

## Current limitations

- Cluster-wide presence and connection admission require PostgreSQL mode; in-memory mode is process-local.
- The cluster-wide limits use PostgreSQL advisory locks and active connection leases; they do not provide a multi-region global consensus system.
- Participant role changes are fanned out to connected gateways through the PostgreSQL presence notification stream; authorization is still revalidated on every realtime operation.
- Invitation credentials are finite-lived and owner-rotatable/revocable on this feature line; existing invitations are backfilled with their original creation time plus 24 hours, so invitations older than that expire at migration time.
- Access credentials use a compatibility window of up to 90 days by default. After all clients support refresh, operators can enable rotating refresh credentials and the 10-minute access-token lifetime.
- Workspace file writes, remote filesystem/path authorization, debugger, and server-side remote execution are not implemented. A limited shared-terminal relay exists only as an opt-in host-side shell pilot: the host must approve locally, commands run with the host OS user's permissions, and the workspace directory is not a sandbox. It is disabled by default and should remain disabled for untrusted or first-time testers.
- This remains pre-alpha software; do not expose an unreviewed deployment publicly.


### Outbox dead-letter operations (Upstash mode)

The protected internal operator endpoints are available only when `COLLABORATION_EVENT_TRANSPORT=upstash` is configured with the existing `COLLABORATION_OUTBOX_DISPATCH_SECRET` (at least 32 bytes). Use `GET /internal/outbox/dead-letters?limit=50` to inspect up to 100 dead-letter records; response metadata excludes event payloads. To replay one event, send `POST /internal/outbox/dead-letters/:eventId/replay` with JSON `{ "operatorLabel": "your-operator-id", "reason": "Explain the reviewed repair decision." }`. Replay is transactional and audited in `collaboration_event_outbox_audit`; it resets the retry counter and makes the event eligible again. The replayed event remains the aggregate head and must publish before later events proceed. `operatorLabel` is a self-declared audit label, not verified identity; the shared secret authenticates possession of the operator credential only. Treat the bearer secret as an administrative credential and never expose it in client applications, logs, or URLs. Per-operator identity and credential rotation remain production hardening requirements.
