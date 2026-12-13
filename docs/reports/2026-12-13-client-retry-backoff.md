# Client pending-operation retry and backoff

**Date:** 2026-12-13  
**Branch:** `prep/marketplace-package-fixes`  
**Execution status:** retry logic and regression tests committed; no runtime tests executed in this session.

## Finding

The local journal correctly retained operations after a failed send or negative ACK, but `DocumentSyncManager.flushPending()` simply stopped. It retried only when another local edit occurred or a reconnect caused a fresh document sync. A transient server persistence failure could therefore leave the document visibly connected while the pending queue remained idle indefinitely.

Generic server `protocol.error` messages also lacked an operation ID for normal `document.update` operations, so the realtime client could wait for the full 15-second ACK timeout and the document manager could not associate stale/read-only errors with the correct pending item.

## Correction

- Added bounded exponential retry scheduling for pending document operations, starting at one second and capped at 30 seconds.
- Retries reuse the original Yjs bytes and operation ID; no new operation is generated.
- Timers are cancelled when documents close, the manager stops, or the participant becomes a viewer. A fresh sync resets the retry state.
- A correlated `DOCUMENT_STALE` response blocks automatic replay until a fresh document sync. A correlated `READ_ONLY` response pauses the operation until editor permission is restored.
- Added `DocumentSyncManager.setSession()`; the extension calls it when the server changes the local participant role, so regaining editor permission resumes eligible pending work.
- Server `protocol.error` messages now optionally carry exactly one validated UUID: `operationId` for normal document updates or `transferId` for chunked transfers.
- The realtime client resolves only the matching pending ACK owned by the socket that received the correlated error.
- The protocol runtime schema, TypeScript declarations, README, and tests now document both correlation forms.

## Regression coverage authored

- Automatic retry after a transient send failure without requiring another editor change.
- Same operation ID is reused across automatic retries.
- Stale operation errors block retries until a fresh sync.
- Viewer permission cancels background retry; restored editor permission resumes the preserved operation.
- Server read-only update errors include the operation ID.
- Protocol errors accept legacy uncorrelated messages and valid operation/transfer IDs, while rejecting malformed IDs, unknown fields, or both IDs at once.

Tests are authored but not executed. Full extension, realtime, protocol, and PostgreSQL test suites remain required after CI/CD resources return.

## Remaining considerations

- Exercise long database outages and rate-limit recovery under real WebSocket conditions.
- Confirm retries remain bounded under many simultaneously shared documents.
- Verify the UX for a permanently rejected operation and for stale-document recovery with two real clients.


## Leave-session recovery safety

The leave workflow now attempts active pending operations and checks the persisted recovery store for every unacknowledged operation in the current session, including journals belonging to documents that were already closed. Before revoking membership, the user is warned and can export recovery or explicitly leave anyway. If edits are made while the leave request is in flight, the post-leave barrier records the existing recovery marker and preserves the manager/journal. A subsequent cleanup attempt offers export before finishing local cleanup; journals remain on the device and are not silently deleted.

Offline/reconnect transitions now cancel retry timers and mark active document entries unsynced. The extension does not keep retrying against a closed socket or after server-side membership revocation. A successful reconnect reopens documents, obtains a fresh sync response, and resumes the preserved operation IDs. Regression coverage was added for this pause/resume lifecycle.

The recovery export command now waits for pending local journal writes before reading the archive. If the latest local persistence fails, it still exports the last durable journals but explicitly warns that recent edits may be absent.

Session pending-operation counts use a dedicated bounded per-journal scan instead of building the complete export archive. This keeps the leave warning available even when the combined recovery archive exceeds the 64 MiB export cap; each journal is still size-bounded and identity/schema validated before its operation count is trusted.

### Reconnect callback integration correction
A source-level follow-up found that the connection-aware retry method existed but the extension lifecycle callback did not invoke it on both transitions. The callback now pauses document synchronization for every non-connected state, marks it available on `connected`, and reopens documents only after that transition. The permission-change callback now calls `setSession(updatedSession)` rather than mutating the manager's session field directly, ensuring viewer-to-editor transitions resume eligible queued work. Regression assertions cover both directions and the role setter. Tests remain authored but unexecuted.

The same session setter is now used for credential refresh and session replacement, not only realtime role-change events. This removes the remaining direct mutations of `documentSync.session` and keeps all session lifecycle updates on one code path.
