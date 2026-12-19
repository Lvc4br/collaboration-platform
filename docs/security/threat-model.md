# Initial Threat Model

## Assets
- Source code and workspace contents.
- Credentials, environment variables, SSH material, and tokens.
- Session identity, invitations, and access grants.
- Terminal and process access (limited, consent-gated shared-shell pilot on the host computer).
- Debugger state and forwarded network ports (future capabilities).
- Collaboration history and audit records.

## Trust boundaries
1. Editor extension to collaboration server.
2. Host participant to invited participants.
3. Editor extension to future local agent.
4. Cloud deployment to self-hosted deployment.
5. P2P peers and relay infrastructure.

## Primary threats
- Unauthorized session joining or privilege escalation.
- Malicious participant sending commands or crafted protocol messages.
- Accidental exposure of secrets or sensitive files.
- Compromised extension or local agent.
- Replay, session fixation, and stolen invitation tokens.
- Cross-session/document event leakage.
- WebSocket connection exhaustion, oversized frames, and message flooding.
- Abuse of shared-terminal execution and future port forwarding.
- Denial of service through oversized or high-frequency messages.

## Mitigations implemented on the current feature line
- Random bearer credentials and server-side token-hash lookup.
- Owner/editor/viewer authorization for session and document writes, refreshed for already-connected sockets.
- WebSocket authentication before session-room admission; credentials stay out of URLs.
- Runtime schema validation, frame-size limits, 16 MiB transfer ceiling, 48 KiB chunks, SHA-256 verification, timeout cleanup, and transfer rate limits.
- PostgreSQL-backed atomic HTTP API rate limits shared across production replicas, with hashed client buckets, bounded expiry cleanup, and Retry-After responses. Development mode retains the in-memory limiter; arbitrary forwarded-IP headers are not trusted. These buckets are process-local and key off the TCP peer address; behind a reverse proxy this may collapse all users into one bucket unless a trusted client-IP boundary is deliberately configured. They are not a distributed abuse-control boundary.
- PostgreSQL LISTEN notification loss is treated as transient event loss: gateways evict cached document replicas and sockets, then wait for gateway lease cleanup and expiry reconciliation before reopening admission after either presence or document listener recovery.
- Per-connection presence/document event limits and a bounded pending-message queue; document transfers have separate start/chunk/control limits.
- A capability-grant domain and VS Code host flow that require explicit local-host consent, restrict shared-shell grants to editors and the terminal capability, bound grant lifetime, support host revocation/emergency stop, and reject arbitrary audit metadata.
- Self-host Compose baseline keeps PostgreSQL private, binds the app to host loopback, mounts database credentials as secrets, and runs the server as a non-root read-only container with dropped capabilities.
- Document subscription checks and subscriber-scoped broadcasts.
- Durable update journal, optimistic sequence checks, snapshot compaction, and idempotency receipts.
- Active WebSocket grants are revalidated on inbound messages and heartbeat; revoked tokens/participants are disconnected.
- VS Code SecretStorage for access tokens.
- Explicit workspace-sharing consent, workspace-relative paths, and default exclusions for common secret files/directories and binary/out-of-workspace content.
- Workspace document sharing resolves existing file and workspace paths canonically, rejects symlinks whose targets escape the selected workspace root, and rejects multiply linked files that could expose content also reachable outside the workspace.

## Additional mitigations before expanding execution features
- Strong identity and short-lived, revocable credentials.
- Server-side authorization for every privileged operation.
- Local consent and capability allowlists.
- Auditable grants, revocations, and sensitive actions.
- No automatic remote shell execution.
- Broader secret discovery/redaction and path traversal review beyond the current document-level realpath containment check.
- Security tests for cross-session and cross-role access.
- Isolation and resource limits for terminal/debug/port-forwarding agents.

## Realtime transport requirements
- Authenticate before accepting a WebSocket into a session room.
- Derive participant identity server-side from a token hash lookup.
- Never place bearer credentials in query strings or log them.
- Enforce frame-size, transfer-size, and transfer-operation limits.
- Validate each event and restrict event types.
- Scope broadcasts to authenticated session and document subscriptions.
- Clean up awareness and transfer state on close, timeout, and gateway shutdown.

## Current pre-alpha limitations

The current feature line has PostgreSQL support, while local development defaults to in-memory state. PostgreSQL-backed presence, document awareness, and document-update fan-out support multi-gateway coordination; the supplied self-host Compose deployment still starts a single server instance, and shared-terminal relay remains same-gateway only. Workspace exclusions are defense-in-depth, not a guarantee that every secret is detected. The shared shell is not a sandbox: commands run with the host user's OS permissions. The extension and server are not security-certified. Do not expose the prototype to untrusted networks or use it with sensitive workspaces.


## Privacy engineering baseline

Privacy-by-design requirements are mandatory for new and changed features. See [`AGENTS.md`](../../AGENTS.md) and [`privacy-engineering-lgpd-baseline.md`](./privacy-engineering-lgpd-baseline.md), adapted from [goul4rt/lgpd-skills](https://github.com/goul4rt/lgpd-skills). Additional threat categories to assess for relevant flows include unnecessary personal-data collection, identity or presence metadata leakage, sensitive workspace content in logs/telemetry, over-retention across snapshots/backups/outbox/recovery journals, failure to honor data-subject requests, third-party/international data transfer, and processing involving minors. The baseline is an engineering rule and does not establish legal compliance; unresolved matters require documented human/privacy/legal review.

## Realtime revocation propagation (2026-12-18)

A source audit found a revocation window for idle WebSocket connections: access identity was revalidated on every inbound message and on the periodic heartbeat, but participant leave/session close did not actively notify realtime gateways. A revoked idle socket could therefore remain subscribed to session/document fan-out until the next heartbeat. The leave endpoint now emits a presence lifecycle event after the credential/session transaction commits. PostgreSQL and in-memory presence adapters publish participant.left or session.closed; each gateway closes matching sockets, whose normal close cleanup removes document subscriptions and awareness. This is prompt best-effort propagation backed by existing periodic authorization checks, not a claim of synchronous cross-region delivery. Verify notification delivery, reconnect behavior, and close cleanup with PostgreSQL multi-gateway integration tests before production acceptance.

## In-flight document transfer authorization (2026-12-18)

The document write paths were reviewed for authorization races. PostgreSQL incremental updates and snapshot transfers re-read session status and participant role inside the same transaction that locks and commits the document revision; the in-memory runtime serializes session operations. This prevents a stale WebSocket role snapshot from authorizing a durable write after a downgrade or revocation. One resource-retention edge was hardened: if a participant is downgraded to viewer while a chunked transfer is in progress, a denied chunk/complete now aborts the assembler entry and releases its reserved memory. The regression test covers this lifecycle. Static source review only; execute tests and run PostgreSQL concurrent role-change/write tests before production acceptance.

## Cross-session realtime isolation review (2026-12-18)

A focused source audit verified that in-process document cache/load keys are the serialized `(sessionId, documentId)` pair; document persistence reads, writes, receipts, snapshots, and notifications carry both identifiers; and document fan-out iterates only the subscriber set attached to that session-scoped cache entry. Presence snapshots and awareness queries are likewise filtered by session, with awareness additionally filtered by document. PostgreSQL awareness leases join their parent presence lease on gateway, connection, session, and participant identity. Existing realtime regression coverage exercises identical document IDs in separate sessions; a new in-memory presence regression covers identical awareness document IDs across sessions and verifies that removing one session's awareness does not remove the other. This is a source-level/in-memory test addition only: tests have not been executed, and equivalent live PostgreSQL multi-session/multi-gateway acceptance remains required.

## Distributed outbox and gateway delivery review (2026-12-18)

Reviewed the PostgreSQL outbox claim/lease/ack path and Upstash Streams consumer path. Claims expose only the earliest unpublished event for each aggregate; a later event remains blocked while its predecessor is pending, leased, retrying, or dead-lettered. Distinct aggregates may dispatch concurrently. A successful stream append is the durable acceptance point; Pub/Sub is only a wakeup hint, and each gateway reads the stream independently. Delivery is at-least-once: a publish followed by lost/expired acknowledgement can be replayed with the same stable event ID, so consumers must tolerate duplicates. Stream trimming is detected and forces authoritative reconciliation before advancing the consumer cursor. Document aggregate IDs are derived from both session and document IDs; a PostgreSQL integration regression now verifies that identical document IDs in different sessions produce distinct aggregates and independent aggregate sequences. Source review and test authoring only; run the PostgreSQL integration suite and two-gateway Redis/PostgreSQL fault-injection acceptance before production.

## WebSocket resource-bound review (2026-12-18)

The realtime gateway already bounds inbound WebSocket frame size (96 KiB), disables per-message compression, limits active connections per session and gateway, bounds per-socket queued messages, applies per-event rate limits, caps document count per session, and bounds transfer count/bytes/expiry. The audit identified that the 416-message queue ceiling was only per socket: at the configured 500-connection ceiling, aggregate queued work could therefore grow to 208,000 messages. Added a gateway-wide pending-message ceiling (default 1,024, configurable with `COLLABORATION_MAX_PENDING_MESSAGES_PER_GATEWAY`, range 1–100,000); a socket exceeding either queue ceiling is closed with 1013. This reduces aggregate queued work but is not a hard process-memory budget because message sizes and parsed-object overhead vary. Load/flood tests and production capacity sizing remain required; tests are authored, not executed.


## WebSocket authorization heartbeat concurrency review (2026-12-18)

Authorization revalidation previously awaited each connected socket serially. A slow repository lookup for one client could delay ping scheduling for every later client and increase false disconnects during load. The heartbeat now processes snapshots in batches of 25 using concurrent lookups, bounding database fan-out while avoiding per-socket serialization. Failure remains fail-closed for the gateway's open realtime clients. A regression test uses a short injected heartbeat interval and blocks lookups to verify that at least two checks enter concurrently. Test execution and load profiling remain pending.

- Realtime presence admission revalidates the active session and exact participant identity inside the lease transaction, holding shared row locks against concurrent session closure, participant removal, and role/name changes. Rejected admissions close with policy code 1008; this does not replace per-message authorization.
