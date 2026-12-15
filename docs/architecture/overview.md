# Architecture Overview

## Status

This document describes the current feature-line implementation and separates it from planned work. The implementation is developed through draft pull requests; checked or tested work on that line is not necessarily merged into `main` or production-ready.

The project is pre-alpha. Do not use it to expose production workspaces, terminals, credentials, or sensitive data.

## System boundaries

### Editor adapters

The first adapter targets VS Code. It translates editor events and capabilities into versioned, editor-neutral protocol messages. Shared product logic must not import VS Code APIs directly. The extension currently provides session and participant views, lifecycle commands, role management, collaborative text synchronization, presence/activity, and cursor/selection awareness.

### Control plane

Owns session lifecycle, invitations, authorization, and persistence. The current feature line implements create/join/read/role-change/leave flows, owner/editor/viewer roles, finite-lived invitation credentials with owner-only rotation/revocation, short-lived access tokens, rotating refresh-token families, reuse detection, and in-memory and PostgreSQL persistence. Access and refresh secrets are stored only as hashes server-side; the VS Code client stores its credential pair atomically in SecretStorage. PostgreSQL runtime bootstrap and migrations are covered by real-database integration tests.

Full account identity, hardened user authentication, organization management, SSO, and durable organization-level audit management are not implemented.

### Realtime plane

Owns authenticated WebSocket connections, presence, collaborative document synchronization, chunked transfer, reconnect, and awareness.

The current feature line implements:
- Authenticated WebSocket upgrades and server-side token/session/participant resolution.
- In-process gateway rooms and PostgreSQL-backed cross-gateway participant presence snapshots, join/leave fan-out, connection leases, and recovery.
- Cross-gateway activity-state and cursor/selection awareness fan-out with bounded leases.
- Yjs document updates, durable PostgreSQL journal and snapshots, compaction, large/chunked transfers, and offline reconciliation.
- Multi-instance document update fan-out through PostgreSQL notifications, with consistent snapshot/journal reads.
- Per-connection and PostgreSQL-backed cluster-wide rate limits, connection admission controls, bounded queues, payload limits, heartbeat, and backpressure.

Access credentials are revalidated at realtime authorization checkpoints. When a credential family rotates, the extension reconnects with the new access token; expired or revoked credentials fail closed. The gateway still uses in-process rooms for its local connection lifecycle; PostgreSQL coordinates the implemented cross-gateway presence and document fan-out paths. Broader sustained-load, fuzz, abuse, and distributed-failure testing remains planned.

### Execution plane

A future local agent may expose explicitly granted capabilities such as terminal, filesystem operations, debugging, and port forwarding.

The current codebase contains a scoped capability-grant domain: local-host consent, editor-only grants, resource/action scopes, expiry, revocation, and structured audit events. These grants are policy-domain functionality only. There is no local agent and no OS-level terminal, filesystem, debugger, or port-forwarding execution path.

Any future agent must run with least privilege, validate authorization at the trusted local boundary, require explicit consent for sensitive operations, audit security-relevant actions, support revocation and emergency stop, and never interpret remote messages as shell commands by default.

### Connectivity

The current product uses a client-to-server WebSocket transport. Cloud-hosted and self-hosted deployments are goals; the repository includes a single-host Docker Compose baseline with PostgreSQL, mounted secrets, loopback binding, container hardening, backup/restore guidance, and a Caddy TLS/reverse-proxy example.

Peer-to-peer connectivity and authenticated relay fallback are not implemented. They must not be represented as current capabilities.

## Initial deployment shape

The server is a modular monolith with explicit package boundaries. Development defaults to in-memory persistence. PostgreSQL is selected through runtime configuration and is required for the durable multi-gateway paths and production-mode deployment. PostgreSQL-backed leases, notifications, rate limits, admission coordination, document journal, and snapshots support the implemented cross-gateway workflows.

Split signaling, relay, or execution services only when measured operational or security needs justify them. Redis or another broker may be evaluated if PostgreSQL notifications cease to meet measured requirements; it is not a current dependency.

## Technology choices

- Node.js 22+ and JavaScript ESM for the current server implementation.
- VS Code Extension API for the first editor adapter.
- Native Node HTTP server for the session API.
- WebSocket transport for presence and document synchronization.
- Yjs for collaborative text CRDT and relative cursor anchors.
- PostgreSQL for durable relational state, document journal, snapshots, idempotency receipts, leases, notifications, and cluster-wide coordination.
- Docker Compose for the current self-hosted baseline.
- WebRTC with STUN/TURN remains a possible future option for peer connectivity.
- OpenTelemetry and broader production operations remain planned.

## Non-functional requirements

- Authorization is checked at trusted service boundaries, not only in the UI.
- Protocol messages are versioned and validated.
- Reconnect and duplicate-message behavior is deterministic and tested.
- Sensitive data is excluded from logs by default.
- Workspace sharing is opt-in and excludes known sensitive paths by default.
- Resource use is bounded through payload limits, rate limits, timeouts, leases, and backpressure.
- The core can be tested without a live cloud account.
- Self-hosting must not require a proprietary control plane.
- Sensitive local capabilities must require explicit consent, scoped grants, expiry, revocation, and auditable decisions before any OS-level implementation is enabled.

## Planned work

The roadmap remains the source of truth for milestone tracking. Major areas not yet implemented include:
- Production account identity, organizations, SSO, and organization-level authentication policies.
- A local agent wired to OS-level capability execution.
- Shared/private terminal, debugging, and port forwarding.
- Local emergency stop and broader capability lifecycle UX.
- Sustained-load, fuzzing, abuse, accessibility, and distributed-failure testing.
- Production monitoring, disaster-recovery drills, and multi-region deployment.
- P2P, authenticated relay, public SDK/plugin API, and additional editor adapters.
- Marketplace release and broader UX polish.
