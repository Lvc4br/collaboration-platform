# Changelog

All notable changes to the Collaboration Platform VS Code extension are documented here.

This project is pre-alpha. Versions and features may change before the first stable release.

## [Unreleased]

- Add a regression ensuring a worker whose lease was reclaimed cannot acknowledge or reschedule an outbox event using stale ownership.

- Serialize all process-local outbox dispatch entry points behind one shared queue, preventing overlapping claims from reusing the same worker identity and allowing stale in-flight work to acknowledge a renewed lease.

- Claim outbox events in immediately processed concurrency-sized batches so later leases do not expire while waiting behind earlier publish waves.

- Add a persistence regression proving a document journal append and its idempotency receipt roll back together when the transactional outbox insert fails.

- Skip redundant durable document-state reads for duplicate or stale PostgreSQL notification sequences while preserving reconciliation for newly observed commits.

- During PostgreSQL presence-listener recovery, await prior gateway lease cleanup, retry gateway-wide lease removal, and expire stale leases before reopening realtime admission.
- Apply the same lease-cleanup and expiry barrier when the PostgreSQL document-notification listener reconnects; add a regression test for the isolated document-listener outage.

- Add PostgreSQL-backed shared HTTP rate-limit buckets for production, hashed bucket identifiers, bounded expiry cleanup, and regression coverage; retain direct socket peer identity and ignore untrusted forwarding headers.
- Redact unexpected HTTP 500 details and raw realtime repository/provider exceptions from operational logs; add regression coverage for generic HTTP failures and sanitized realtime failure logs.

- Prevent unexpected server and repository exceptions from leaking internal details through HTTP 500 responses; preserve only explicitly classified client errors and add an HTTP regression test.

- Serialize recovery count/export reads with per-document append/ACK writers; reject partially initialized v2 journals and preserve imported legacy journal identity.
- Add count/export read-barrier regressions and establish mandatory privacy-engineering rules and source-backed data-flow inventory for the extension.

- Bind pending document acknowledgements to their originating WebSocket and ignore stale connection events after reconnect.
- Make large document transfer replay idempotent after uncertain sends and transient persistence failures.
- Correlate document operation protocol errors with pending updates/transfers so failed sends settle immediately instead of waiting for the ACK timeout.
- Preserve gateway replica updates and peer fan-out when a sender disconnects after durable transfer persistence has started.
- Retry pending document operations automatically with bounded exponential backoff while preserving idempotency IDs; pause stale/read-only operations until synchronization or permission is restored.
- Check unacknowledged recovery journals before leaving a session, including closed documents; offer export and preserve offline recovery after server revocation.
- Pause background retries while offline or after session teardown; resume preserved operations only after reconnect and fresh synchronization.
- Pin the VSIX packaging CLI; complete dependency lockfile and clean-package verification.
- Continue hardening session authorization, durable document synchronization, reconnect recovery, and multi-gateway behavior.
- Improve VSIX packaging validation and localization coverage.
- Add a 128×128 PNG extension icon and declare it in the VS Code extension manifest.
- Include the extension changelog and repository NOTICE in the staged VSIX contents.
- Add a root `npm run prepare:vsix` command that completes verification before creating the VSIX.
- Remove any previous VSIX before packaging and fail if VSCE does not produce a non-empty artifact; add a regression test for stale-artifact prevention.
- Complete clean-install, upgrade, and two-computer acceptance testing before Marketplace publication.

## [0.1.0] — Initial development preview

- Add Sessions and Participants views in the VS Code Activity Bar.
- Add invitation-based session creation and joining, invitation rotation, and revocation.
- Add owner-managed editor/viewer roles and live participant presence.
- Add opt-in Yjs text-document synchronization, cursor awareness, and reconnect reconciliation.
- Store session credentials in VS Code SecretStorage.
- Add an early host-approved shared-terminal pilot with explicit security limitations.

This preview is for controlled development testing only. It is not a stable or production release.

- Correct reconnect retry lifecycle integration and apply role changes through the document-sync manager's session setter.

- Route credential refresh, session replacement and permission changes through the document-sync session setter.

- Realtime authorization hardening: participant leave and owner session closure now publish lifecycle notifications to all realtime gateways, which close affected sockets promptly and run normal document/awareness cleanup. Existing per-message and heartbeat authorization checks remain as defense in depth. Regression tests cover immediate revocation; execution and PostgreSQL multi-gateway validation are pending.

- Security hardening: denied continuation/completion of an in-flight document transfer after editor-to-viewer downgrade now aborts the transfer and releases its reserved memory. Added regression coverage for downgrade and safe transfer-ID reuse after re-promotion. Tests are authored but not yet executed.

- Audit realtime document, presence, and awareness scoping across sessions; add a regression for identical awareness document IDs in separate sessions and isolated removal. Source review is positive; automated execution and PostgreSQL multi-gateway acceptance remain pending.

- Review distributed outbox ordering, lease-based dispatch, at-least-once replay, stream-gap reconciliation, and session-scoped document aggregate identity. Add PostgreSQL integration coverage for identical document IDs across sessions; execution and multi-gateway fault-injection remain pending.

- Realtime resource hardening: add a configurable gateway-wide pending-message ceiling in addition to the per-socket cap, preventing queued work from scaling as the per-socket allowance multiplied by every connected client. Default 1,024; environment variable `COLLABORATION_MAX_PENDING_MESSAGES_PER_GATEWAY`. Regression and config tests added; not yet executed.

- Realtime reliability: authorization heartbeat checks now run in bounded batches of 25, preventing a slow per-connection database lookup from serially delaying ping scheduling for all remaining clients. Regression test added; execution and load profiling pending.
