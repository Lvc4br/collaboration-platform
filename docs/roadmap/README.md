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
- [ ] Account identity, hardened account auth, audit persistence, and organization management.
- [x] Refresh-token families, atomic rotation, operation-ID duplicate handling, reuse detection, and leave/close revocation (PRs #80/#81). Defaults: 30-day inactivity and 90-day absolute lifetime. Short access-token expiry (10-minute default) is opt-in after compatible clients are deployed; migration 010 invalidates legacy access tokens and participants must rejoin after rollout.
- [x] Invitation expiry, owner-only rotation/revocation, database-time validation, and PostgreSQL cross-gateway integration coverage (PRs #78/#79). Default lifetime is 24 hours, configurable from 5 minutes to 7 days.
- [x] Active socket invalidation on credential revocation and participant role refresh.

## M2 — Realtime presence and transport
- [x] Authenticated WebSocket upgrade using bearer authorization header.
- [x] Server-side token-to-session/participant resolution.
- [x] In-process session rooms and online participant snapshots.
- [x] Join/leave presence fan-out, including multi-connection counting.
- [x] Ping/pong heartbeat and bounded frame sizes.
- [x] Transfer rate limits, per-connection memory bounds, timeouts, and outbound backpressure.
- [x] Per-address HTTP rate limits for session creation, join, read, role change, leave, and credential refresh.
- [x] VS Code connection status, participant list, and bounded reconnect.
- [x] Per-connection rate limits for presence and document events, plus bounded pending-message queues.
- [ ] Broader abuse, load, and distributed-rate-limit testing.
- [x] PostgreSQL-backed cross-gateway participant presence snapshots, join/leave fan-out, per-connection leases, bounded expiry, and listener recovery.
- [x] Cross-gateway generic `presence.update` activity-state fan-out with PostgreSQL-backed per-connection activity leases and VS Code focus/cursor hints.
- [x] PostgreSQL-backed participant rate limits shared across gateways for presence, document operations, and chunked transfers.
- [x] PostgreSQL-backed cluster-wide connection admission with serialized session/global capacity checks and lease-coordinated heartbeats.
- [x] Concurrent PostgreSQL admission/rate-limit contention tests and real two-gateway rate-limit enforcement coverage.
- [ ] Broader abuse, sustained-load, and distributed failure testing.

## M3 — Collaborative document editing
- [x] Adopt Yjs for shared text documents.
- [x] Document update authorization and schema/size validation.
- [x] CRDT update transport, durable journal, snapshots, and compaction.
- [x] Large initial/incremental sync and large updates through chunked transfers.
- [x] VS Code local/remote text synchronization and viewer read-only behavior.
- [x] Offline local update reconciliation and reconnect tests (while Extension Host remains alive).
- [x] Remote cursors/selections with Yjs relative cursor anchors.
- [x] Multi-instance durable document update fan-out through PostgreSQL notifications and consistent snapshot/journal reads.
- [x] Cross-gateway cursor/selection awareness leases, fan-out, removal, and recovery from listener interruption.
- [x] Real PostgreSQL two-gateway integration coverage for document updates and awareness.
- [ ] Post-commit ACK protocol for document updates and snapshots; stable operation IDs across retries.
- [ ] Durable local Yjs snapshot/pending-update recovery after Extension Host restart.
- [ ] PostgreSQL integration test for initial empty-document snapshot receipt at sequence zero.
- [ ] Deterministic cross-gateway `document.open` race/reconciliation test.
- [ ] Session/workspace document allowlist and realpath/symlink confinement tests.
- [ ] Broader concurrency, fuzzing, and long-running session tests.

## M4 — VS Code product experience
- [x] Activity Bar, Sessions and Participants views.
- [x] Start/join/leave commands and SecretStorage.
- [x] Initial visual identity and status states.
- [x] Explicit workspace-sharing consent and sensitive-path exclusions.
- [x] Participant-colored cursor and selection decorations.
- [x] Owner-managed participant editor/viewer roles from the VS Code Participants view, backed by server-side authorization.
- [x] Live cross-gateway participant role-change notifications and local VS Code permission-state reconciliation.
- [x] Live session summary with connection, participant, role, activity, and aggregate connection counts.
- [x] Reproducible VSIX packaging with a downloadable CI artifact (not a Marketplace release).
- [x] Screen-reader labels for session/participant trees and Brazilian Portuguese localization for manifest and runtime UI.
- [x] Owner-only invitation rotation/revocation commands, expiry display, and pt-BR localization.
- [x] Atomic SecretStorage credential pair, proactive refresh, cross-window operation coordination, realtime reconnect with rotated access token, and rejoin recovery that preserves unsent local edits in memory.
- [ ] Recovery of unacknowledged edits across Extension Host/process restart.
- [ ] Broader accessibility audit, additional locales, UX polish, and Marketplace release.

## M5 — Secure local capabilities
- [x] Scoped capability-grant domain with local-host consent, editor-only grants, expiry, resource/action checks, revocation, and structured audit events.
- [x] Host-owned in-memory LocalCapabilityAuthority with private grant registry, local approval callback, current-role rechecks, participant/session revocation, structured audit, and emergency stop.
- [x] Implement an isolated child-process IPC bootstrap with session/host-bound handshake, strict sequence validation, private in-memory grant registry, per-action authorization, revocation, and emergency stop.
- [x] Add a LocalCapabilityBroker that synchronizes the host consent authority and agent registry, rolling back grants or force-stopping the agent on IPC failures.
- [x] Wire LocalCapabilityAuthority and LocalAgentClient into VS Code host-consent UI and authenticated session request flow for the early shared-shell pilot.
- [x] Local agent and explicit capability grants wired to the OS-level shell process for the early shared-shell pilot; this is not OS sandboxing.
- [x] Early host-approved shared-shell pilot with editor-only grants, bounded IPC, expiry/revocation, and emergency stop. Limitations: pipe-based (not PTY), same-gateway relay, host-user OS permissions; workspace is only the initial working directory.
- [ ] True PTY terminal parity, cross-gateway terminal relay, and OS-level process isolation.
- [ ] Debugging and port forwarding with consent and audit.
- [x] Host revocation and local emergency stop for the early shared-shell pilot.
- [ ] Exclude shared terminal from general v1.0.0 until sandboxing, relay, PTY, and process lifecycle guarantees are complete.

## M6 — Deployment and ecosystem
- [x] Single-host Docker Compose self-hosting baseline with PostgreSQL, mounted secrets, loopback binding, and container hardening.
- [x] PostgreSQL backup/restore, safe backup retention, Caddy TLS/reverse-proxy baseline, and self-hosted restart/persistence CI verification.
- [ ] Vercel Functions deployment adapter, Hobby-duration reconnect acceptance, and real Preview deployment validation.
- [ ] Upstash Streams two-gateway acceptance, including outbox ordering, duplicate delivery, XADD/PUBLISH partial failure, initial cursor trimming, SSE outage, and PostgreSQL reconciliation.
- [ ] Include required activity/cursor/awareness fan-out in optional Upstash mode or document and test the reduced behavior.
- [ ] Broader production operations, monitoring, disaster-recovery drills, and multi-region deployment.
- [ ] P2P and authenticated relay fallback.
- [ ] Public SDK, plugin API, and additional editor adapters.
- [ ] Organizations, SSO, retention, audit export, and operational hardening.

## v1.0.0 — Stable release gates

The project is **not v1.0.0-ready**. The following gates are mandatory before creating a stable tag:

### P0 — Data integrity
- [ ] Post-commit ACK for document updates and snapshots; idempotent retries with stable operation IDs.
- [ ] Durable local pending-update/snapshot storage and Extension Host restart recovery.
- [ ] Real PostgreSQL test for empty-document snapshot receipt at sequence zero.
- [ ] Monotonic per-aggregate outbox sequence allocation and ordered dispatch under concurrent workers/retries.

### P1 — Authorization and distributed correctness
- [ ] Race-free document open/reconciliation across gateways.
- [ ] Session/workspace authorization for document IDs and realpath/symlink confinement.
- [ ] Upstash partial-publish, cursor-trim, SSE-stall, presence fan-out, and replay/reconciliation tests.
- [ ] Two-computer manual acceptance for editing, permissions, disconnect/reconnect, and recovery.

### P1 — Operational readiness
- [ ] CI green on the exact release candidate commit.
- [ ] Reproducible VSIX installation and upgrade test.
- [ ] Backup/restore drill and documented recovery procedure.
- [ ] Security review, abuse/load tests, and operational limits/monitoring.
- [ ] Real deployment acceptance for the selected hosting model; no cloud adapter is considered accepted from unit/CI tests alone.

### Release policy
- Do not create `v1.0.0`, bump release manifests, or claim stable status until the gates above pass and versioning policy is aligned.
- Keep shared terminal outside the general stable release until OS-level sandboxing, cross-gateway relay, PTY/process lifecycle, and security tests are complete.
- Keep credential refresh opt-in until all supported clients are compatible.
- January 2027 is an aggressive planning target, not a completion guarantee.

See the [2026-12-11 technical audit report](../reports/2026-12-11-project-audit.md) for evidence, impact, and detailed acceptance criteria.
