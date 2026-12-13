# Implementation Log

Last updated: 2026-12-13

This file records the current feature-line state. The current collaborative editing work is in draft PRs #14–#25 and is not merged into `main`. The project remains pre-alpha; passing CI does not imply production readiness.

## Repository and governance
- Public repository: `Lvc4br/collaboration-platform`.
- License: Apache-2.0.
- Feature branches, Conventional Commits, PR review, tests, and security documentation are expected.
- Universal CI/CD is a separate repository and is not modified by this project.

## Session and HTTP API
- Versioned protocol envelope and runtime validation.
- Session creation, invitation join, read, role change, and leave.
- Owner/editor/viewer roles.
- Random bearer credentials; persistence stores token hashes.
- HTTP JSON body limited to 8 KiB.
- Per-address fixed-window limits on session creation, joining, reads, role changes, and leave operations; 429 responses include Retry-After.
- Development entry point binds to `127.0.0.1`.
- PostgreSQL is selectable through `COLLABORATION_STORAGE=postgres`; production mode requires PostgreSQL and runs migrations at startup.

## Persistence and document durability
- In-memory and PostgreSQL session/document repositories.
- PostgreSQL migrations and runtime bootstrap.
- Session-scoped Yjs document journal with optimistic sequence checks.
- Durable snapshot compaction, idempotency receipts, and replay after gateway restart.
- Large inbound updates are stored as merged snapshots before the live replica is changed or subscribers are notified.

## Realtime transport
- WebSocket endpoint `/v1/realtime`.
- Authentication from bearer token in Upgrade Authorization header.
- Token hash resolved server-side to session and participant.
- Session-scoped in-memory rooms and multiple connections per participant.
- Initial online participant snapshot, join/leave fan-out, and ping/pong heartbeat.
- Document subscriptions, role checks refreshed against the current session on every message, active socket revocation, state-vector synchronization, and subscriber-only update fan-out.
- Large initial sync, incremental sync, and inbound updates use bounded 48 KiB chunks, 16 MiB transfer ceilings, SHA-256 validation, timeouts, per-connection transfer/event rate limits, a 416-message pending queue cap, and awaited outbound sends.
- Presence/awareness and document state remain single-process; distributed fan-out is not implemented.

## VS Code extension
- Activity Bar container, Sessions and Participants views.
- Start/join/leave/refresh/settings commands.
- Invitation copied to clipboard.
- Access token stored with VS Code SecretStorage.
- Live status, participant view, and capped exponential reconnect.
- Explicit workspace-sharing consent before file content is sent.
- Workspace-relative document identities; common secret files/directories, binary content, and files outside the workspace are excluded.
- Yjs text synchronization for local and remote edits, large updates, viewer read-only behavior, and pending local update reconciliation on reconnect.
- Cursor and first-selection awareness with participant-colored decorations and Yjs relative anchors.

## Capability policy foundation
- A standalone capability-grant domain requires explicit approval by the local host, grants only to editor participants, binds each grant to a session/resource/action set, expires within one hour, and supports local-host revocation.
- Structured audit events reject arbitrary metadata. The package does not execute commands or access local resources.

## Self-hosted deployment baseline
- Docker Compose runs the Node 22 server and PostgreSQL 16 with persistent storage and startup migrations.
- PostgreSQL credentials are generated locally and mounted as Compose secrets; the server accepts DATABASE_URL_FILE.
- Server container uses a non-root user, read-only root filesystem, dropped Linux capabilities, no-new-privileges, health checks, and a loopback-only host port.

## Not implemented
- Full account identity, organizations, SSO, and audit export.
- Distributed rate limiting and broader load/abuse testing.
- Local agent and terminal, filesystem execution, debugging, or port-forwarding sharing.
- Multi-instance pub/sub, distributed awareness, and horizontal scaling.
- Cloud hosting, relay, P2P, production deployment automation.
- Production-ready VSIX publishing and marketplace release.

## Safe-use rules
- Keep development server bound to loopback.
- Do not expose the pre-alpha service to untrusted networks or use it with sensitive production workspaces.
- Treat invitations and access tokens as secrets.
- Workspace sharing is opt-in, but review the files in the workspace before granting consent.
- No remote execution feature exists. Future execution requires explicit local consent, scoped permissions, audit, revocation, and threat-model review.
- Green CI means the checked tests passed; it is not a security certification.

## Related pull requests
- PR #14: PostgreSQL runtime bootstrap.
- PR #15: Yjs snapshot compaction and durable receipts.
- PR #16–#17: bounded chunk transfer protocol.
- PR #18–#19: realtime chunked transfer integration and large-document synchronization.
- PR #20–#21: VS Code transfer receiver and Yjs workspace text synchronization.
- PR #23–#25: cursor/selection awareness and Yjs relative cursor anchors.


## 2026-12-13 — Recovery and release hardening on preparation branch

- Document recovery barrier now waits for in-flight update ACKs and the journal write scheduled after a successful ACK, including documents closed while an ACK is pending.
- Realtime ACK entries are socket-owned. Superseded WebSocket open/message/close events are ignored, and delayed timeout/send callbacks cannot delete a replacement retry with the same operation ID.
- Large inbound transfer declarations can be replayed with the same transfer ID only when document, byte length, chunk size, and SHA-256 are unchanged. Identical chunks can be replayed after completion during bounded persistence retry; conflicting or new bytes remain rejected.
- Regression tests cover transfer replay after transient storage failure, stale ACK ownership, and recovery barriers. These tests are authored but not executed in this session.
- VSIX packaging CLI is pinned to `@vscode/vsce@4.1.1`. A committed dependency lockfile, clean package generation, package inspection, and Marketplace icon/publisher checks remain open.
- GitHub Actions, remote builds, deployments, PR creation, merge, and publication remain frozen until the user confirms CI/CD resources have returned.

- Repository hygiene: corrected a malformed literal-escaped newline in the root `.gitignore` so the self-hosted `/secrets/` directory is actually ignored; added a foundation regression test. Visual identity documentation now reflects the implemented realtime connection states.
- Packaging CLI pinned to `@vscode/vsce@4.1.1`; full dependency lockfile and clean package inspection remain release gates.

- Transfer commit lifecycle: if the sender disconnects after durable snapshot persistence begins, the gateway now continues the committed replica/outbox/peer-update path even though the per-socket assembler has already released its reservation. A delayed-persistence realtime regression was authored; execution remains pending.
- Transfer failure feedback now includes a validated transfer ID, allowing the VS Code client to settle only the matching socket-owned ACK wait immediately rather than waiting for the 15-second timeout.

- Public protocol TypeScript declarations now match the runtime v1 message families, including document sync/awareness, durable update ACK/rejection, chunked transfer ACK, correlated protocol errors, and the host-approved terminal pilot. The bootstrap `session.snapshot` shape is separately typed because it is not a standard validated envelope.
- Historical architecture/ADR documents were corrected or explicitly marked historical where their original "not implemented" status no longer matched the current feature branch.

- Client retry behavior: pending document operations now retry automatically with bounded exponential backoff (1–30 seconds), preserving operation IDs. Stale operations pause until fresh sync; read-only operations pause until editor permission returns. Protocol errors correlate normal updates by `operationId` and large transfers by `transferId`, and only the matching socket-owned ACK wait is settled.

- Leave-session safety: the extension now attempts active pending sends and counts current-session journals (including closed documents) before revoking membership. It warns and offers recovery export; if new edits remain after server revocation, it preserves the offline recovery marker and requires an explicit export/cleanup decision. Recovery journals are never silently deleted.

- Retry lifecycle is connection-aware: reconnecting/offline transitions cancel retry timers and mark entries unsynced; reconnect reopens documents and resumes the same operation IDs after fresh synchronization. Session teardown with preserved recovery also pauses background sends.

- Session recovery counting no longer materializes the full export archive or inherits its 64 MiB aggregate limit; the new per-journal scan validates identity and caps each journal read before counting operations.

- Packaging drift reduction: VSCE CLI and the extension's direct runtime dependencies (ws, yjs) are pinned to exact versions. A committed lockfile is still required to lock transitive dependencies and produce a reproducible clean package.

- Follow-up integration fix: realtime lifecycle now calls `setConnectionAvailable(false)` on every non-connected state and `true` before reopening documents after connect; permission changes use `DocumentSyncManager.setSession()` so role transitions execute retry-resume logic.

- All extension session refresh/replacement/role-change paths now call `DocumentSyncManager.setSession()`; no direct writes to `documentSync.session` remain.

- Added a realtime regression test for full session closure: an already-connected guest socket must be rejected on its next message after the owner closes the session and all credentials are revoked. Authored, not executed.
