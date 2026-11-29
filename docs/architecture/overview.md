# Architecture Overview

## Status

This document defines the initial direction, not a claim that these components are implemented.

## System boundaries

### Editor adapters
The first adapter targets VS Code. Adapters translate editor events and capabilities into versioned, editor-neutral protocol messages. Shared product logic must not import VS Code APIs directly.

### Control plane
Owns identity, teams, invitations, session lifecycle, authorization policy, persistence, and audit events.

### Realtime plane
Owns presence, document synchronization, signaling, reconnection, and transport negotiation. Yjs is a leading CRDT candidate, subject to focused evaluation and reconnect/offline tests.

### Execution plane
A local agent may expose explicitly granted capabilities such as terminal, filesystem operations, debugging, and port forwarding. It must run with least privilege, enforce local consent, and never treat remote messages as shell commands by default.

### Connectivity
Support cloud-hosted and self-hosted deployments. Attempt peer-to-peer connectivity where practical, with authenticated relay fallback for NAT/firewall constraints. P2P must not be assumed to work universally.

## Initial deployment shape
Start as a modular monolith with clear package boundaries. Split signaling, relay, or execution services only when measured operational or security needs justify it.

## Candidate technology choices
- TypeScript and Node.js for shared contracts and initial services.
- VS Code Extension API for the first editor adapter.
- Fastify or an equivalent maintained HTTP framework for the API.
- WebSocket for control/realtime messaging.
- Yjs or another CRDT after technical evaluation.
- PostgreSQL for durable relational state.
- Redis only when presence/fan-out needs justify it.
- WebRTC with STUN/TURN for peer connectivity.
- Docker for reproducible local infrastructure.
- OpenTelemetry for observability.

These are candidates, not irreversible commitments. Record final selections in ADRs.

## Non-functional requirements
- Authorization checked at trusted service boundaries.
- Protocol messages versioned and validated.
- Deterministic reconnect and duplicate-message behavior.
- Sensitive data excluded from logs by default.
- Testable without a live cloud account.
- Self-hosting must not require a proprietary control plane.
