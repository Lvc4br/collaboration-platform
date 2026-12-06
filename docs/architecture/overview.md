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

A separate local agent is connected to the VS Code extension through a versioned, bounded child-process IPC channel. The current feature line includes an early shared-shell pilot: an editor requests access, the host approves through a modal local prompt, and a scoped, expiring grant authorizes terminal input/output. The shell starts in the host's selected workspace directory, but it runs with the host user's normal OS permissions; the directory is not a filesystem sandbox.

The pilot uses pipes rather than a true PTY. Full-screen terminal applications, terminal resize, and some TTY-dependent programs are unsupported. Terminal relay currently requires participants to connect to the same realtime gateway. The host can revoke access, close the terminal, or use the emergency-stop command. These controls make the pilot suitable only for trusted collaborators and non-production development, not a production execution service.

Filesystem operations, debugging, and port forwarding are not implemented. The capability authority provides local consent, editor-only grants, resource/action scopes, expiry, revocation, and structured audit events for future capabilities.

Any future agent must run with least privilege, validate authorization at the trusted local boundary, require explicit consent for sensitive operations, audit security-relevant actions, support revocation and emergency stop, and never interpret remote messages as shell commands by default.

### Connectivity

The current product uses a client-to-server WebSocket transport. Cloud-hosted and self-hosted deployments are goals; the repository includes a single-host Docker Compose baseline with PostgreSQL, mounted secrets, loopback binding, container hardening, backup/restore guidance, and a Caddy TLS/reverse-proxy example.

Peer-to-peer connectivity and authenticated relay fallback are not implemented. Terminal message relay also remains gateway-local. They must not be represented as current capabilities.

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
- Sensitive local capabilities must require explicit consent, scoped grants, expiry, revocation, and auditable decisions; the current shell pilot additionally needs OS-level isolation before production use.

## Planned work

The roadmap remains the source of truth for milestone tracking. Major areas not yet implemented include:
- Production account identity, organizations, SSO, and organization-level authentication policies.
- True PTY support, cross-gateway terminal relay, and stronger process isolation for shared terminal.
- Filesystem operations, debugging, and port forwarding.
- Broader capability lifecycle UX and production-grade OS-level isolation.
- Sustained-load, fuzzing, abuse, accessibility, and distributed-failure testing.
- Production monitoring, disaster-recovery drills, and multi-region deployment.
- P2P, authenticated relay, public SDK/plugin API, and additional editor adapters.
- Marketplace release and broader UX polish.
