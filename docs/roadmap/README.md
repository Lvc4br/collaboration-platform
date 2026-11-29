# Roadmap

This roadmap is directional. Milestones must be decomposed into reviewed issues before implementation.

## M0 — Foundation
- [x] Repository governance and Apache-2.0 license.
- [x] Initial architecture boundaries and ADRs.
- [x] Security and contribution policies.
- [x] Minimal CI validation.

## M1 — Protocol and session domain
- [x] Versioned message envelope and runtime validation.
- [x] Session lifecycle domain operations.
- [x] Owner/editor/viewer authorization rules.
- [x] Unit tests for validation and role boundaries.
- [ ] Authenticated server transport and server-derived identity.
- [ ] Persistence and integration tests.
- [ ] CRDT synchronization and reconnect/state recovery.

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
