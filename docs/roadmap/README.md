# Roadmap

This roadmap distinguishes delivered work on the current feature line from planned work. A checked item means implementation and tests exist in the draft feature-branch chain; it does not mean the work has been merged into `main` or is production-ready.

## M0 — Foundation
- [x] Public repository and Apache-2.0 license.
- [x] Architecture boundaries, ADRs, security and contribution policies.
- [x] CI foundation validation.

## M1 — Session lifecycle and persistence
- [x] Versioned protocol envelope and runtime validation.
- [x] Session lifecycle domain and owner/editor/viewer authorization.
- [x] Local HTTP API: create, join, read, change role, leave.
- [x] In-memory and PostgreSQL repositories and migrations.
- [x] PostgreSQL runtime bootstrap and real-database integration tests on the feature line.
- [ ] Account identity, hardened auth, audit persistence, and organization management.
- [x] Active socket invalidation on credential revocation and participant role refresh.

## M2 — Realtime presence and transport
- [x] Authenticated WebSocket upgrade using bearer authorization header.
- [x] Server-side token-to-session/participant resolution.
- [x] In-process session rooms and online participant snapshots.
- [x] Join/leave presence fan-out, including multi-connection counting.
- [x] Ping/pong heartbeat and bounded frame sizes.
- [x] Transfer rate limits, per-connection memory bounds, timeouts, and outbound backpressure.
- [x] Per-address HTTP rate limits for session creation, join, read, role change, and leave.
- [x] VS Code connection status, participant list, and bounded reconnect.
- [x] Per-connection rate limits for presence and document events, plus bounded pending-message queues.
- [ ] Broader abuse, load, and distributed-rate-limit testing.
- [x] PostgreSQL presence leases, heartbeat/expiry, and reconnecting LISTEN/NOTIFY event subscription.
- [ ] Cross-gateway participant presence and Yjs awareness fan-out (gateway integration and CI still in progress).
- [ ] Cluster-wide session/global connection admission (PR #56; final CI pending).
- [ ] Broader abuse, load, and distributed-rate-limit testing.

## M3 — Collaborative document editing
- [x] Adopt Yjs for shared text documents.
- [x] Document update authorization and schema/size validation.
- [x] CRDT update transport, durable journal, snapshots, and compaction.
- [x] Large initial/incremental sync and large updates through chunked transfers.
- [x] VS Code local/remote text synchronization and viewer read-only behavior.
- [x] Offline local update reconciliation and reconnect tests.
- [x] Remote cursors/selections with Yjs relative cursor anchors.
- [x] PostgreSQL multi-instance durable document fan-out with consistent snapshot/journal reads.
- [ ] Robust cross-reconnect transfer recovery, including interrupted chunked transfers.
- [ ] Broader concurrency, fuzzing, and long-running session tests.
- [ ] Broader concurrency, fuzzing, and long-running session tests.

## M4 — VS Code product experience
- [x] Activity Bar, Sessions and Participants views.
- [x] Start/join/leave commands and SecretStorage.
- [x] Initial visual identity and status states.
- [x] Explicit workspace-sharing consent and sensitive-path exclusions.
- [x] Participant-colored cursor and selection decorations.
- [ ] Permission management and richer session summary.
- [ ] VSIX packaging, accessibility, localization, UX polish, and marketplace release.

## M5 — Secure local capabilities
- [x] Scoped capability-grant domain with local-host consent, editor-only grants, expiry, resource/action checks, revocation, and structured audit events.
- [ ] Local agent and explicit capability grants wired to OS-level operations.
- [ ] Private/shared terminal with command consent and audit.
- [ ] Debugging and port forwarding with consent and audit.
- [ ] Revocation and local emergency stop.

## M6 — Deployment and ecosystem
- [x] Single-host Docker Compose self-hosting baseline with PostgreSQL, mounted secrets, loopback binding, and container hardening.
- [x] Caddy HTTPS reverse-proxy deployment option.
- [x] PostgreSQL backup/restore workflow and safe backup retention.
- [ ] Production operations runbooks, monitoring/alerting, automated restore drills, and high-availability orchestration.
- [ ] P2P and authenticated relay fallback.
- [ ] Public SDK, plugin API, and additional editor adapters.
- [ ] Organizations, SSO, retention, audit export, and operational hardening.
