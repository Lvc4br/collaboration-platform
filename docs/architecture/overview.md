# Architecture Overview

## Status

This is the target architecture and must be read alongside [the implementation log](../status/implementation-log.md). A documented component is not necessarily implemented.

## System boundaries

### Editor adapters
The first adapter targets VS Code. Adapters translate editor events and capabilities into versioned, editor-neutral protocol messages. Shared product logic must not import VS Code APIs directly.

### Control plane
Owns session lifecycle, invitations, authorization, persistence, and eventually accounts, organizations, and audit events. The current pre-alpha implements session lifecycle and bearer-token authorization, not full user identity.

### Realtime plane
Owns authenticated WebSocket connections, presence, document synchronization, reconnection, and transport negotiation. The first proposed slice is presence-only. Yjs is the leading CRDT candidate for a later document-sync milestone, subject to evaluation and reconnect/offline tests.

### Execution plane
A future local agent may expose explicitly granted capabilities such as terminal, filesystem operations, debugging, and port forwarding. It must run with least privilege, enforce local consent, and never treat remote messages as shell commands by default. No execution plane is currently implemented.

### Connectivity
Cloud-hosted and self-hosted deployments are product goals. P2P may be attempted where practical, with authenticated relay fallback for NAT/firewall constraints. Neither P2P nor relay is currently implemented.

## Initial deployment shape

Start as a modular monolith with clear package boundaries. The first realtime implementation uses in-process rooms. Split signaling, relay, or execution services only when measured operational or security needs justify it.

## Technology choices

- Node.js 22+ and JavaScript ESM for the current server implementation.
- VS Code Extension API for the first editor adapter.
- Native Node HTTP server for the small pre-alpha API.
- WebSocket library to be selected/introduced for realtime transport.
- Yjs for document CRDT only after presence transport and protocol boundaries are tested.
- PostgreSQL for durable relational state; bootstrap integration is tracked separately.
- Redis only when cross-instance presence/fan-out requires it.
- WebRTC with STUN/TURN for future peer connectivity.
- Docker and OpenTelemetry in later deployment/operations milestones.

## Non-functional requirements

- Authorization checked at trusted service boundaries.
- Protocol messages versioned and validated.
- Deterministic reconnect and duplicate-message behavior.
- Sensitive data excluded from logs by default.
- Testable without a live cloud account.
- Self-hosting must not require a proprietary control plane.
