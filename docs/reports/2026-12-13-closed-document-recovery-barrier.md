# Closed-document recovery persistence barrier audit

Date: 2026-12-13  
Branch: `prep/marketplace-package-fixes`

## Change

The extension previously removed a document from `DocumentSyncManager.entries` as soon as VS Code closed it. A pending asynchronous journal write could still be running, while `flushRecovery()` only enumerated active entries. Leaving a session immediately after closing a document could therefore finish its barrier without awaiting that final write.

The manager now tracks entries with outstanding recovery persistence separately from active documents:

- Scheduling a journal write adds its entry to `pendingPersistenceEntries`.
- A successful write removes the entry only if no newer persistence revision was scheduled while it ran.
- Failed writes remain tracked and continue to make `flushRecovery()` fail closed.
- `flushRecovery()` waits for the union of active documents and entries with pending persistence.

This preserves normal document-close behavior while making the leave-session barrier cover recently closed documents.

## Regression coverage

Added a test that blocks a journal write, closes its document, starts the recovery barrier, and verifies the barrier remains pending until the write is released and persisted.

## Verification status

- Static source verification: completed; tracking set, revision-aware cleanup, barrier union, and regression test are present on this branch.
- Automated tests: authored, not executed.
- GitHub Actions / CI: intentionally not triggered. The project is under the user's temporary CI/CD resource freeze until resources are confirmed available again.
- No pull request, merge, deployment, or release was created.

## Remaining limitations

This change covers writes already scheduled for a document before it closes. It does not guarantee recovery if the operating system or storage device fails during the write, and it does not replace the separate export/recovery workflow.

## Related shutdown path: disabling workspace sharing

The same durability barrier is now applied before the `Disable Workspace Sync` command stops the document manager. If local persistence fails, the command reports the error and leaves sharing/sync state intact instead of tearing down the manager. A static regression test verifies that the barrier precedes manager shutdown and consent-state update.

This prevents a second path from bypassing the recovery guarantee: closing the sharing feature while leaving the collaboration session active.

## Extension Host shutdown

The extension's `deactivate()` now returns the asynchronous shutdown promise. Before realtime teardown, it awaits `DocumentSyncManager.flushRecovery()`, which includes both open documents and recently closed documents that still have pending persistence writes.

If the barrier fails, the extension writes the failure to its output channel, tears down realtime while preserving the document-sync manager for the remainder of shutdown, and rejects the deactivation promise so the failure is not silently reported as a clean shutdown. The VS Code host may still terminate the process; this is a best-effort durability barrier, not a guarantee against forced process termination or operating-system failure.

A static regression test verifies that the handler is installed before asynchronous startup, that deactivation returns its promise, and that the recovery barrier precedes realtime teardown.

## Abrupt power-loss durability

Recovery journal writes already synced the temporary file before its atomic rename/link. The store now also attempts to sync the containing directory after publishing the journal filename and after deleting an empty journal. This covers the directory-entry portion of the durability sequence on filesystems that support directory handles and `fsync`.

On Windows and some virtual/network filesystems, directory handles may be unavailable. Known unsupported/permission error codes are treated as a platform limitation; the journal file itself is still synced before replacement. Other I/O errors propagate and make the persistence barrier fail rather than being silently ignored.

Regression tests verify that file sync precedes directory sync, that deletion also syncs the directory, and that a platform returning `EPERM` for directory handles still persists the journal.

This reduces (but cannot eliminate) loss risk during sudden power failure. Hardware write caches, filesystem semantics, forced process termination, and storage-device failure remain outside the extension's guarantees.

## Abandoned temporary-file cleanup

Atomic journal replacement writes a uniquely named temporary file before publishing the committed journal. A process crash can leave that temporary file behind. The store now removes only temporary files matching its recovery-journal naming convention and older than 24 hours, during journal loading. Recent temporary files are preserved, as are unrelated files. The cleanup syncs the directory after removing abandoned entries.

The cleanup tolerates a file disappearing between directory enumeration and metadata inspection, which can happen when multiple documents restore concurrently. It does not treat temporary files as committed recovery data: if a crash occurred before the atomic rename/link, the previous committed journal remains authoritative. A temp file alone cannot be safely promoted because the store cannot prove that its contents represent a completed operation sequence.

Tests were added for stale-vs-recent temporary files, preservation of unrelated files, cleanup during load, and preservation of the committed journal. These tests have not been executed.


## ACK-to-journal shutdown race

A follow-up inspection found that the previous barrier covered scheduled disk writes but did not explicitly await an update already in flight awaiting its server ACK. The ACK path removes an operation from the in-memory queue only after `sendDocumentUpdate()` returns true, then schedules the journal rewrite. However, a shutdown/leave barrier could previously observe the earlier persistence queue and finish while the network operation was still unresolved.

The manager now tracks entries with an active flush separately from active documents and pending disk writes. `flushRecovery()` includes that set, awaits an in-flight flush, and then repeats the revision-aware persistence barrier so the post-ACK journal rewrite is included. This tracking also survives normal document close because the flush entry remains referenced until its promise settles.

Regression tests were added for:
- closing a document while its update is awaiting ACK, then verifying shutdown recovery remains blocked until the ACK and empty-journal write complete;
- a negative/no-ACK result retaining the operation in the recovery journal.

Automated tests remain authored but not executed. No Actions, remote builds, PRs, merges, or deployments were triggered during the CI/CD freeze.


## Reconnect and stale-ACK ownership

A further review found that pending document acknowledgements were keyed only by operation ID in a connection-wide map. The message listener on an older WebSocket could therefore observe an acknowledgement after a reconnect and attempt to settle an operation that had been resent on the replacement socket. The old socket's `close` handler also iterated the shared map and could clear pending work belonging to the new connection.

The client now ignores inbound frames and close handling from superseded sockets. Each pending ACK records its owning socket, and ACK/rejection handlers settle it only when the frame arrives on that socket. Close handling only clears entries owned by the closing socket. Timeout and send-failure callbacks compare the map's current entry by object identity before deleting it, preventing a delayed callback from deleting a newer retry that reuses the same idempotency operation ID.

Static regression checks were added for socket ownership, stale close/frame guards, and identity-checked cleanup. They are authored but not executed while the CI/CD resource freeze remains active. This is source-level regression coverage, not a runtime WebSocket integration test.
