# Client recovery and ambiguous ACK audit

**Date:** 2026-12-12  
**Branch:** `prep/marketplace-package-fixes`  
**Audited implementation baseline:** `309146be8a35152bfd3a24b9c922a31a9b8c58a4`  
**Execution status:** regression test authored and committed; not executed. GitHub Actions remains frozen pending resource renewal.

## Scenario

A client sends a document update. The server durably accepts it, but the ACK is lost because the connection drops before the client receives confirmation. The local recovery journal must retain the operation and its stable operation ID.

On reconnect, the client restores the pending Yjs update, receives the server state (which already contains that update), and retries the original operation. The server's idempotency receipt must recognize the retry rather than append the same logical operation again. The client may clear the local journal only after the matching ACK.

## Existing behavior reviewed

- `sendDocumentUpdateInternal()` waits for the matching update/transfer ACK; transport send success alone is not treated as acceptance.
- `flushPending()` removes the queue head only after `sendDocumentUpdate()` resolves true.
- A false result leaves the pending operation in memory and on disk.
- Recovery restores the original operation IDs and applies the saved Yjs updates before opening the document.
- The server state vector does not replace a non-empty recovered queue; the client retries those original operations, relying on server idempotency.

## Regression coverage added

`apps/vscode-extension/test/document-sync.test.mjs` now includes a scenario in which the fake server applies the update durably but the client receives a failed/ambiguous send result. After an Extension Host restart, the test supplies the server state containing that update and verifies:

1. the same operation ID is replayed;
2. the server's Yjs document remains logically unchanged (no duplicate text);
3. the client clears its local pending queue after the simulated ACK;
4. the recovery journal is empty only after confirmation.

## Remaining validation

- Run the focused extension tests when CI resources return.
- Validate against the real server repository implementation, not only the fake Yjs server used by the client unit test.
- Exercise a real WebSocket disconnect after database COMMIT but before ACK delivery.
- Confirm operation receipt retention covers the supported offline/retry window.
- Verify stale/rejected operations remain visible to the user and cannot be silently discarded.

No workflow, remote build, deployment, merge, or release was started during this audit.
