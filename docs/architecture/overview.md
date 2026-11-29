# Architecture Overview

## Status

This document describes the target architecture and the current feature-line implementation. The collaborative editing path is implemented in draft pull requests #14–#25; those PRs are not yet merged into `main`. A documented or tested component is not automatically production-ready.

## System boundaries

### Editor adapters

The first adapter targets VS Code. Adapters translate editor events and capabilities into versioned, editor-neutral protocol messages. Shared product logic must not import VS Code APIs directly.

### Control plane

Owns session lifecycle, invitations, authorization, persistence, and eventually accounts, organizations, and audit events. The current feature line implements session lifecycle, owner/editor/viewer roles, bearer-token hashing, in-memory persistence, and PostgreSQL persistence/bootstrap. Full user identity and organization management are not implemented.

### Realtime plane

Owns authenticated WebSocket connections, presence, Yjs document synchronization, chunked transfer, reconnect, and awareness. The current feature line implements session/document-scoped subscriptions, durable document journal and snapshots, large initial/incremental sync, rate-limited inbound transfers, and cursor/selection awareness with relative positions. The gateway remains single-process; distributed presence and multi-instance fan-out are not implemented.

### Execution plane

A future local agent may expose explicitly granted capabilities such as terminal, filesystem operations, debugging, and port forwarding. The capability-grant domain now models local-host consent, editor-only grants, resource/action scopes, expiry, revocation, and structured audit events. No local agent or execution plane is implemented; grants are policy data only. Any agent must run with least privilege and never treat remote messages as shell commands by default.

### Connectivity

Cloud-hosted and self-hosted deployments are product goals. P2P may be attempted where practical, with authenticated relay fallback for NAT/firewall constraints. Neither P2P nor relay is currently implemented.

## Initial deployment shape

The current server is a modular monolith with clear package boundaries. The realtime gateway uses in-process rooms. Development defaults to in-memory persistence; PostgreSQL can be selected through runtime configuration and is required in production mode. Split signaling, relay, or execution services only when measured operational or security needs justify it.

## Technology choices

- Node.js 22+ and JavaScript ESM for the current server implementation.
- VS Code Extension API for the first editor adapter.
- Native Node HTTP server for the session API.
- WebSocket transport for presence and document synchronization.
- Yjs for collaborative text CRDT and relative cursor anchors.
- PostgreSQL for durable relational state, document journal, snapshots, and idempotency receipts.
- Redis or another broker only when cross-instance presence/fan-out is introduced.
- WebRTC with STUN/TURN for future peer connectivity.
- Docker and OpenTelemetry in later deployment/operations work.

## Non-functional requirements

- Authorization checked at trusted service boundaries.
- Protocol messages versioned and validated.
- Deterministic reconnect and duplicate-message behavior.
- Sensitive data excluded from logs by default.
- Workspace sharing is opt-in and excludes known secret paths by default.
- Testable without a live cloud account.
- Self-hosting must not require a proprietary control plane.
