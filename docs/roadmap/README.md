# Roadmap

This roadmap distinguishes delivered work from planned work. A checked item means implementation and tests exist on the current feature line; it does not imply production readiness.

## M0 — Foundation
- [x] Public repository and Apache-2.0 license.
- [x] Architecture boundaries, ADRs, security and contribution policies.
- [x] CI foundation validation.

## M1 — Session lifecycle and persistence
- [x] Versioned protocol envelope and runtime validation.
- [x] Session lifecycle domain and owner/editor/viewer authorization.
- [x] Local-only HTTP API: create, join, read, change role, leave.
- [x] In-memory repository and PostgreSQL schema/adapter.
- [ ] PostgreSQL bootstrap integration and real-database integration tests (tracked separately).
- [ ] Account identity, hardened auth, rate limiting, and audit persistence.

## M2 — Realtime presence
- [x] Authenticated WebSocket upgrade using bearer authorization header.
- [x] Server-side token-to-session/participant resolution.
- [x] In-process session rooms and online participant snapshots.
- [x] Join/leave presence fan-out, including multi-connection counting.
- [x] Ping/pong heartbeat and maximum payload size.
- [x] VS Code connection status, participant list, and bounded reconnect.
- [ ] Active socket invalidation on token revocation.
- [ ] Server-side event rate limiting and broader abuse tests.
- [ ] Presence state updates from editor focus/idle state.
- [ ] Multi-instance fan-out and durable presence strategy if required.

## M3 — Collaborative document editing
- [ ] Evaluate and adopt Yjs (or documented alternative).
- [ ] Document update authorization and schema/size validation.
- [ ] CRDT update transport and state snapshots.
- [ ] Remote cursors, selections, and editor decorations.
- [ ] Offline recovery, reconnect and conflict tests.

## M4 — VS Code product experience
- [x] Activity Bar, Sessions and Participants views.
- [x] Start/join/leave commands and SecretStorage.
- [x] Initial visual identity and status states.
- [ ] Permission management and richer session summary.
- [ ] VSIX packaging, accessibility, localization, UX polish.

## M5 — Secure local capabilities
- [ ] Local agent, explicit capability grants, private/shared terminal.
- [ ] Debugging and port forwarding with consent and audit.
- [ ] Revocation and local emergency stop.

## M6 — Deployment and ecosystem
- [ ] Self-hosted deployment, P2P and authenticated relay fallback.
- [ ] Public SDK, plugin API and additional editor adapters.
- [ ] Organizations, SSO, retention, audit export and operational hardening.
