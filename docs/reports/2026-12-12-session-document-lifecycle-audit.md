# Session and document lifecycle recovery audit

**Date:** 2026-12-12  
**Branch:** `prep/marketplace-package-fixes`  
**Audited baseline:** `7828f02399aad2ee0e851ba559a6f03e058ba6f6`  
**Execution status:** static source audit; no tests, workflows, builds, or deployments executed.

## Scope

Reviewed the PostgreSQL and in-memory session repositories, session HTTP routes, VS Code leave-session command, document synchronization shutdown, local recovery store, and document foreign-key lifecycle.

## Findings

### 1. Owner departure closes the session but retains document data

`PostgresSessionRepository.leaveSession()` closes a session when its owner leaves, deletes access tokens and invitation data, and removes participants. It does not delete the session row or its documents. The document table references the session with `ON DELETE CASCADE`, but the current HTTP API exposes no session deletion / data-erasure route.

Consequences:

- Closed sessions become inaccessible to normal participants, but their snapshots, update receipts, and any remaining document data remain in PostgreSQL.
- Receipt retention is therefore not only bounded by explicit document deletion; in the current public API, there is no normal session deletion path.
- This may be intentional archival behavior, but it needs an explicit retention and deletion policy. It must not be described as automatic deletion when a session closes.

### 2. A participant leaving does not erase the local recovery journal

The VS Code `leaveSession` command stops realtime, clears credentials and session metadata, and disables workspace-sync consent. The recovery store is keyed by the pair (session ID, document ID), and no deletion is performed on leave.

This avoids silently destroying pending edits, but the files become orphaned from the normal UI: the session identity and credentials are gone, and there is no current recovery-management command to inspect, export, or discard the old queue. Starting or joining another session uses a different session ID and will not automatically replay those operations.

Do not automatically delete these files on leave. A safe product flow should first expose pending-operation counts and provide explicit export/discard choices.

### 3. Leave can race with local recovery persistence

Local document edits enqueue `persistPending()` asynchronously. The leave command calls `stopRealtime()` and clears session state, but the reviewed shutdown path does not await each document entry's `persistenceQueue` or expose an asynchronous flush barrier before completing the leave flow.

The send path itself waits for persistence before transmitting, which protects normal update delivery. However, a user can initiate leave while a local journal write is still in flight. The leave command currently has no explicit guarantee that all queued local recovery writes have completed before it reports success.

This is a potential local data-loss window on abrupt process termination during the leave sequence. It requires a coordinated async shutdown contract; simply deleting recovery files or making stop synchronous would make the situation worse.

### 4. Closing a session invalidates access, not pending local work

When the owner closes a session, credentials are removed server-side and the participant list is deleted. Other clients will fail authorization and disconnect. Their local recovery journals may still contain pending operations, but those operations cannot be committed to the now-closed session.

The extension needs a clear terminal state for this case: preserve local edits, identify that the remote session is closed, and offer export/recovery rather than silently retrying indefinitely or discarding the queue.

### 5. Document close is not document deletion

The realtime `document.close` message removes a document from a participant's active in-memory realtime state; it does not delete the persistent document. Persistent deletion is currently tied to foreign-key cascade from session deletion, while receipt rows survive document compaction.

## Risk assessment

| Area | Finding | Risk |
|---|---|---|
| Server persistence | Closed sessions retain snapshots, journal rows and receipts | Retention/privacy policy gap |
| Local recovery | Leave preserves but strands old session journals | High usability/recovery gap |
| Leave shutdown | No awaited recovery persistence barrier | Potential local data-loss race |
| Owner closes session | Remote writes become impossible while local pending work may remain | High recovery UX gap |
| Document close | Not a persistent delete operation | Expected behavior; clarify naming/docs |

## Recommended implementation order

1. Add an asynchronous document-sync shutdown barrier that waits for all queued recovery writes and reports persistence failures. The leave flow must not claim a clean handoff if the barrier fails.
2. Add a pending-edits check before leaving or closing a session. Offer an explicit export/preserve path; never silently discard.
3. Add a recovery-journal inventory/restore UI for journals whose original session is closed or credentials are unavailable.
4. Define session data retention, export, and deletion semantics. If deletion is implemented, require owner confirmation and ensure document rows and receipts are removed atomically through the session/document foreign-key cascade.
5. Add integration tests for owner close, non-owner leave, persistence-write-in-flight during leave, closed-session recovery UX, and explicit deletion cascade.
6. Document that closing/leaving a session currently revokes access but does not itself erase persisted document data.

## Safety decisions

- No automatic local journal deletion was added.
- No automatic server-side deletion or TTL was added.
- No new API endpoint was added without an explicit retention/authorization contract.
- GitHub Actions and remote resource-consuming operations remain frozen until the user confirms resources are available again.

