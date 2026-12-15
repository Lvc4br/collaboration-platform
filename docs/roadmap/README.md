# Roadmap

This roadmap distinguishes delivered work from planned work. A checked item means implementation and repository tests exist on the current feature line; it does not imply production readiness.

## M0 — Foundation
- [x] Public repository and Apache-2.0 license.
- [x] Initial architecture boundaries, ADRs, security and contribution policies.
- [x] CI foundation validation.

## M1 — Session lifecycle and persistence
- [x] Versioned protocol envelope and runtime validation.
- [x] Session lifecycle domain operations.
- [x] Owner/editor/viewer authorization rules.
- [x] Local-only HTTP API: create, join, read, change role, leave.
- [x] Repository contract and in-memory adapter.
- [x] PostgreSQL schema and transactional adapter (bootstrap/migration wiring tracked in a separate PR).
- [ ] PostgreSQL integration tests against a real database.
- [ ] Account identity, hardened auth, rate limiting, and audit persistence.

## M2 — Realtime collaboration
- [ ] Authenticated WebSocket handshake tied to a session access token.
- [ ] Versioned realtime event envelopes and strict payload validation.
- [ ] Presence join/leave/update fan-out.
- [ ] Heartbeats, disconnect cleanup, and reconnect behavior.
- [ ] Document synchronization with Yjs (after protocol/authorization review).
- [ ] Remote cursors, selections, and awareness.
- [ ] Multi-client integration tests and abuse/size limits.

## M3 — VS Code product experience
- [x] Initial Activity Bar container, Sessions and Participants views.
- [x] Start/join/leave commands backed by the HTTP API.
- [x] SecretStorage for access tokens.
- [ ] Live participant list and connection health.
- [ ] Collaborative editor decorations and cursor rendering.
- [ ] VSIX packaging, accessibility, localization, and UX polish.

## M4 — Secure local capabilities
- [ ] Local agent bootstrap and device identity.
- [ ] Explicit per-session capability grants.
- [ ] Private/shared terminal modes, port forwarding and debugging.
- [ ] Revocation, audit, and local emergency stop.

## M5 — Deployment and ecosystem
- [ ] Self-hosted deployment and operational guide.
- [ ] P2P with authenticated relay fallback.
- [ ] Public SDK and plugin API.
- [ ] Additional editor adapters.

## M6 — Professional and enterprise
- [ ] Organization administration and SSO.
- [ ] Retention policies, audit export, policy controls.
- [ ] Observability, scaling, backup/restore, and deployment hardening.
