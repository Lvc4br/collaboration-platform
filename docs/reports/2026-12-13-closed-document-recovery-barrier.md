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
