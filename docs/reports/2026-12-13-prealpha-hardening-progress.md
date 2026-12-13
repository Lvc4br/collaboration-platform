# Preparation branch hardening progress

**Assessment:** 2026-12-13  
**Repository:** Lvc4br/collaboration-platform  
**Branch:** prep/marketplace-package-fixes  
**Starting HEAD verified for this continuation:** `633d41e968d1a0ff83f26483e94b4fb11ee55f7a` (the branch advances as subsequent commits are added; consult GitHub for its live HEAD).  
**Release line:** 0.1.0 development preview  
**Tests executed in this session:** none

## Work completed in this continuation

### Realtime delivery and large transfers
- Pending document ACKs are scoped to the WebSocket that sent the operation. Superseded socket open/message/close events are ignored; stale timeouts and send callbacks cannot delete a replacement retry.
- Large transfer declarations and byte-identical chunks can be replayed safely after uncertain sends and transient persistence failures, using the same stable transfer ID.
- Transfer and ordinary document-operation errors now carry the matching UUID so the client can settle only the correct socket-owned ACK wait without waiting for the full timeout.
- If a sender disconnects after the database transaction has begun, a successful durable snapshot still advances the gateway replica and peer fan-out even though the per-socket assembler was already closed.

### Client recovery and leave safety
- Pending operations retry automatically with bounded exponential backoff (1–30 seconds), preserving their original operation IDs.
- Offline/reconnecting transitions cancel timers and mark entries unsynced. Reconnect reopens documents and retries only after fresh synchronization.
- Stale-operation failures pause until a fresh sync; read-only failures pause until editor permission is restored.
- Leave Session attempts active pending sends and counts current-session journals, including closed documents, before revoking access. The user can export recovery or explicitly leave with unacknowledged edits.
- If edits remain after server revocation, the offline recovery marker is preserved and local cleanup requires an explicit export/finish decision. Journals are not silently deleted.
- Recovery export waits for the latest local persistence. If persistence fails, it exports the last durable journal and warns that the latest edits may be missing.
- Pending-operation counting uses a per-journal bounded scan rather than materializing the full export archive or inheriting its 64 MiB aggregate limit.

### Protocol, packaging, and repository quality
- Public TypeScript protocol declarations now cover runtime v1 document, ACK, transfer, protocol-error, and terminal pilot message families. The bootstrap session.snapshot is typed separately.
- The VSIX CLI is pinned to @vscode/vsce@4.1.1; dependency lockfiles and a clean package inspection remain outstanding.
- Corrected the malformed root .gitignore secrets rule and added regression coverage.
- Updated stale architecture/ADR documents to distinguish historical proposals from the current implementation.

### Reconnect lifecycle integration correction
- The extension lifecycle callback now explicitly pauses the document-sync manager whenever realtime is not connected and resumes it before reopening documents after a successful connection.
- Role changes now flow through `DocumentSyncManager.setSession()` instead of directly mutating its session property, ensuring permission downgrade/upgrade behavior is applied.
- Added source-level regression assertions for connected/disconnected transitions and the session setter. These tests have not been executed.


### Recovery temporary-file cleanup correction
- Static review found that the stale-journal temporary-file matcher was over-escaped and therefore did not match the actual `<sha256>.json.<uuid>.tmp` filenames produced by the writer.
- Corrected the regular expression to match literal dots. The existing regression test covers stale-file removal while preserving fresh and unrelated files.
- Source and test presence were rechecked after the fix. The test remains authored but unexecuted because CI/CD is frozen and no local checkout is available.

## Regression coverage authored, not executed

- Socket ownership, stale ACKs, delayed send callbacks, and operation/transfer error correlation.
- Full transfer replay after transient persistence failure.
- Sender disconnect during durable snapshot persistence with peer fan-out and snapshot verification.
- Automatic client retry, stable operation IDs, stale/read-only blocking, role restoration, and offline/reconnect pause/resume.
- Leave verification with acknowledged, unacknowledged, and closed-document journals.
- Session-scoped recovery counting and corrupt journal fail-closed behavior.
- Protocol runtime validation and TypeScript declaration presence.
- Correct .gitignore rules and localization coverage.

Static source inspection passed for the above implementation markers and test presence. This is not a substitute for executing the tests.

## Outstanding release blockers

1. GitHub Actions and remote builds remain frozen because the user's CI/CD credits/tokens are exhausted. No Actions were run.
2. No local checkout was available for executing Node tests or TypeScript compilation.
3. A committed dependency lockfile and clean, reproducible VSIX build are still required.
4. Marketplace icon (128×128 PNG), publisher ownership/access, support/security contact, and release operations are incomplete.
5. Clean VS Code install/upgrade, two-machine network acceptance, and PostgreSQL two-gateway failure/recovery tests remain outstanding.
6. Production HTTPS deployment, backup/restore drill, monitoring, security review, and terminal isolation decision remain outstanding.
7. The project remains pre-alpha. No PR was opened, no merge/tag/release/deployment was performed, and no Marketplace publication was attempted.

## Next engineering sequence

1. Execute the newly authored focused protocol, recovery, extension, and realtime tests when CI/CD resources are restored.
2. Fix any failures, then run the full test matrix and Windows package checks.
3. Produce and inspect a clean VSIX with locked dependencies.
4. Complete two-machine and two-gateway PostgreSQL acceptance.
5. Resolve Marketplace identity, security review, support, deployment, and rollback gates.
6. Only then prepare a release candidate for explicit review; do not publish automatically.
