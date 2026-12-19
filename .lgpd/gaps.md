# Privacy and release gap register

**Review date:** 2026-12-17  
**Status:** open; items below are not declared fixed.

## P0 — required before public production release

- [ ] **Production HTTP abuse controls.** PostgreSQL-backed atomic HTTP buckets are implemented for production and shared across server replicas; bucket identifiers are hashed and expiry cleanup is bounded. Still verify behavior against a real PostgreSQL instance with multiple server processes, configure a trusted proxy/network boundary or edge/WAF policy where reverse proxies are used, and confirm NAT/proxy users are not unintentionally throttled together. The application deliberately ignores arbitrary forwarding headers.
- [ ] **End-to-end credential and invitation audit.** Trace create/join/refresh/revoke/leave flows and prove tokens/invitation values never enter logs, output channels, URLs, telemetry, crash reports or exports. Add redaction tests.
- [ ] **Server-side data lifecycle.** Document and test deletion/retention for sessions, participants, invitations, documents, presence, outbox/retry events, backups and replicas.
- [ ] **Workspace authorization and scope.** Prove server-side document membership/role checks and file/workspace containment for every sync and transfer path; test unauthorized cross-session/document access.
- [ ] **Terminal threat acceptance.** Keep shared terminal experimental and disabled unless explicitly requested; document its host-OS authority, inspect command/input/output exposure, verify revocation and emergency-stop under process/network failure, and obtain human security review. It is not a sandbox.
- [ ] **Operational logging and error disclosure review.** Inspect extension output, server logs, HTTP errors, WebSocket protocol errors, outbox and deployment logs; add synthetic tests asserting absence of tokens, invitations, source text and personal-data payloads. The HTTP boundary now returns a generic message for unexpected exceptions, and a regression test covers a simulated repository failure; this does not replace the broader log/telemetry audit or executed test evidence.
- [ ] **Recovery lifecycle and concurrency.** Complete cross-window read/write consistency, export/count barriers, v1 migration, import/export limits, local deletion and Windows/POSIX crash/race tests. Preserve unacknowledged edits.
- [ ] **Privacy notice and human review.** Publish accurate data-use/retention information only after the data map is verified; obtain owner and qualified privacy/legal review for controller/processor roles, legal basis, minors, vendors and incident duties.

## P1 — required before broad beta

- [ ] Verify consent default, refusal, withdrawal, session switching, restart and reconnect behavior with automated tests.
- [ ] Verify SecretStorage migration, credential rotation, logout, failed refresh and cleanup behavior on supported VS Code platforms.
- [ ] Define retention and access rules for presence, participant metadata and cursor/activity data.
- [ ] Inventory all external processors and hosting regions, contracts, subprocessors and international transfers.
- [ ] Establish user-facing export/correction/deletion request handling and support escalation.
- [ ] Verify localization/accessibility of all consent and sensitive-capability prompts (English and pt-BR).
- [ ] Establish dependency/SBOM/license review and vulnerability response process.

## P2 — ongoing governance

- [ ] Assign accountable controller/operator and privacy/security contacts.
- [ ] Establish incident triage, evidence preservation and decision escalation with current ANPD requirements.
- [ ] Review the goul4rt/lgpd-skills toolkit revision and primary legal sources on a scheduled basis.
- [ ] Re-run source discovery after material architecture changes and keep evidence current.

## Non-technical decisions (must not be guessed by implementation)

- Intended age range and whether minors are likely users.
- Controller/processor roles and legal basis for each processing purpose.
- Applicable notices, rights-request channel and response ownership.
- Provider contracts, processing regions and international-transfer safeguards.
- Incident severity assessment and any notification decision.

- **Realtime revocation propagation (2026-12-18; source finding addressed, runtime acceptance pending):** an established WebSocket previously learned that a participant had left or that the owner had closed the session only on that socket's next client message or periodic authorization heartbeat. During the idle interval, the socket remained in room/document subscriber sets and could receive fan-out. The HTTP leave path now publishes participant/session revocation through the presence event channel; gateways close matching sockets immediately and remove their leases. Regression tests now assert prompt close after participant leave and owner session closure. PostgreSQL multi-gateway notification delivery and test execution remain unverified; periodic per-message/heartbeat authorization checks remain defense in depth.

- **In-flight document transfer cleanup after permission downgrade (2026-12-18):** source review confirmed that the durable snapshot commit rechecks the participant's current session status and role under PostgreSQL row locks, and incremental updates perform the same authorization check before idempotency handling. The realtime layer now aborts and releases an in-progress transfer reservation when a participant whose role is now viewer attempts to continue or complete that transfer. A regression test covers start-as-editor, downgrade, denied continuation, and transfer-ID reuse after re-promotion. Test execution and PostgreSQL concurrency validation remain pending.

- **Cross-session realtime isolation review (2026-12-18; source review positive, acceptance pending):** document cache/load keys, repository document queries, document notifications, subscriber fan-out, presence snapshots, and awareness lookups were inspected for session scoping. PostgreSQL awareness joins also bind session and participant identity to the parent connection lease. Existing realtime coverage checks identical document IDs across sessions; a new in-memory presence test checks identical awareness document IDs and removal isolation. This does not close the workspace authorization gap: execute tests and add/run PostgreSQL multi-session/multi-gateway acceptance before production.

- **Distributed event/outbox isolation review (2026-12-18; source review positive, acceptance pending):** outbox document aggregates hash the `(sessionId, documentId)` pair; event payloads carry the same scope. Per-aggregate dispatch preserves head-of-line ordering, while stable event IDs support consumer deduplication under at-least-once delivery. Upstash stream trimming invokes authoritative gateway reconciliation before cursor advancement. A PostgreSQL integration regression now covers identical document IDs in separate sessions and independent aggregate sequences. Tests and Redis/PostgreSQL multi-gateway fault-injection have not been executed; operational replay, retention, and event-payload privacy review remain open.

- **Realtime resource exhaustion (2026-12-18; mitigation added, acceptance pending):** inbound frames, connection counts, per-socket queues, event rates, document counts, and transfer reservations have explicit limits. The previous pending-message limit was per socket only; with 500 configured connections it allowed up to 208,000 queued messages. Added a gateway-wide cap of 1,024 by default, configurable within a validated range. This limits queued work but does not establish a byte-accurate memory ceiling or prove resilience under load. Run flood/load tests and memory profiling before production.

- **Realtime heartbeat latency (2026-12-18; mitigation added, acceptance pending):** authorization lookups previously ran sequentially across all sockets, so one slow lookup could delay later keepalive pings. Checks now execute in bounded batches of 25. A concurrency regression test is authored but has not been executed; database-latency/load testing remains required.

- Presence admission now rechecks active-session and participant identity under PostgreSQL shared row locks; real-database race testing is still outstanding.
