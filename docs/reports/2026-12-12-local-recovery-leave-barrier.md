# Local recovery barrier before leaving a collaboration session

Date: 2026-12-12

## Change

The VS Code extension now exposes `DocumentSyncManager.flushRecovery()`. It awaits each currently open shared document's recovery restoration and serialized persistence queue, then surfaces any recorded recovery or persistence error.

The `collaborationPlatform.leaveSession` command now:
1. Runs the barrier before calling the server leave endpoint. If local recovery cannot be persisted, it aborts the leave operation and retains the active session so the user can retry.
2. Runs the barrier again after the server leave request returns, capturing edits queued while that network request was in flight.
3. Only then stops realtime/document synchronization and clears local session credentials and metadata.

No recovery journal is deleted by this change. The existing offline edit queue remains on disk.

## Failure behavior

- A rejected recovery restore or failed journal write prevents the initial server leave request.
- A failed second barrier is surfaced to the user and prevents local cleanup. The server may already have processed the leave request at that point; local credentials/session metadata are deliberately not cleared automatically, and the journal is not deleted. This is a recoverable-but-partial leave state that still needs explicit UX/state handling.
- The barrier waits for local persistence, not for remote document ACKs. It does not block indefinitely on network synchronization.

## Verification status

- Added static tests asserting the leave command invokes the barrier before server access revocation and that the sync manager awaits recovery restoration and persistence.
- Tests were authored but not executed in this environment.
- GitHub Actions/CI/CD remain frozen because the user reported that CI resources/tokens are exhausted until January 2027. No workflow was triggered.

## Remaining work

- Add behavioral tests with delayed and failing recovery-store writes, including edits made during the HTTP leave request.
- Represent the partial-leave state explicitly in the UI and provide a safe recovery/export path for orphaned journals.
- Continue lifecycle and retention audits; do not add automatic journal deletion or server-side data deletion without a defined retention policy.
