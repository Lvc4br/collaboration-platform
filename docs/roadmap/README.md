# Roadmap

This roadmap is directional. Milestones must be decomposed into reviewed issues before implementation.

## M0 — Foundation
- [x] Repository governance and Apache-2.0 license.
- [x] Initial architecture boundaries and ADRs.
- [x] Security and contribution policies.
- [x] Minimal CI validation.

## M1 — Session protocol, API, and persistence
- [x] Versioned message envelope and runtime validation.
- [x] Session lifecycle domain operations.
- [x] Owner/editor/viewer authorization rules.
- [x] Local-only HTTP session API.
- [x] Repository contract and in-memory adapter.
- [x] PostgreSQL relational schema and transactional adapter.
- [x] PostgreSQL driver/bootstrap integration.
- [x] Ordered migration runner with checksum validation and advisory locking.
- [x] Migration runner unit tests.
- [ ] Durable integration tests against a real PostgreSQL service.
- [ ] Hardened account authentication and rate limiting.
- [ ] WebSocket transport, presence fan-out, and CRDT synchronization.
- [ ] Reconnect and state recovery tests.

## M2 — Secure local capabilities
- Local agent bootstrap and identity.
- Explicit per-session capability grants.
- Private and shared terminal modes.
- Port forwarding with consent and audit.
- Revocation and local emergency stop.

## M3 — Developer workflow
- Git status and collaborative review.
- Collaborative debugging.
- Session history and audit views.

## M4 — Communication
- Text chat and presence enhancements.
- Voice/video and screen sharing after privacy and abuse controls.

## M5 — Deployment and ecosystem
- Self-hosted deployment.
- P2P with authenticated relay fallback.
- SDK and plugin API.
- Additional editor adapters.

## M6 — Professional and enterprise capabilities
- Organization administration and SSO.
- Retention policies, audit export, and policy controls.
- Operational observability and deployment hardening.
