# Transfer persistence lifecycle audit

**Date:** 2026-12-12  
**Branch:** `prep/marketplace-package-fixes`  
**Audited head:** `faa593a8d08d0f730e5b962617f6d0e42857b9f2`  
**Execution status:** source changes and test cases committed; automated tests were not executed because the user-confirmed GitHub Actions resource freeze remains in effect and no local checkout/runtime is available in this work session.

## Finding

`DocumentTransferAssembler.complete()` previously verified and assembled the payload, then immediately removed the transfer and released its memory reservation. The realtime gateway only called `documentRepository.storeSnapshot()` afterward. A transient database failure therefore destroyed the only server-side copy before durable acceptance and prevented retrying the same transfer.

## Implemented correction

1. `complete()` now verifies SHA-256 and returns an independent byte array without releasing the reservation.
2. A completed transfer enters a persistence-in-flight state: its inactivity timer is paused so a slow but active database transaction cannot expire the transfer before the server can commit it.
3. `commit()` refuses to release an unverified or incomplete transfer and releases the reservation only after `storeSnapshot()` resolves successfully. The gateway then schedules outbox dispatch, sends `document.transfer.ack`, updates the live replica, and relays to peers.
4. If persistence fails transiently, the gateway calls `retry()` to re-arm bounded inactivity expiry; a subsequent `document.transfer.complete` can retry the same verified payload.
5. Terminal validation failures, conflicting transfer receipts, and stale document sequence failures abort and release the transfer instead of retaining an unrecoverable payload.
6. Disconnect, document close, explicit abort, checksum mismatch, timeout after a failed attempt, and gateway shutdown continue to release reservations.

## Regression coverage authored

- Protocol test: verified completion retains memory until explicit commit.
- Protocol test: completed bytes can be retried after a failed persistence attempt; returned byte arrays are independent copies.
- Protocol test: an in-flight persistence attempt remains reserved; a failed attempt re-arms bounded expiry.
- Realtime test: first `storeSnapshot()` call fails transiently, the same transfer ID is retried, durable snapshot succeeds, and ACK is emitted only after success.
- Realtime test: stale-sequence rejection releases the buffer; another completion attempt does not reach persistence again.

## Files changed

- `packages/protocol/src/document-transfer.js`
- `packages/protocol/src/document-transfer.d.ts`
- `apps/server/src/realtime.js`
- `tests/document-transfer.test.mjs`
- `apps/server/test/realtime.test.mjs`
- `docs/architecture/realtime-chunked-document-transfer.md`

## Validation still required

- Run `node --test tests/document-transfer.test.mjs`.
- Run the focused realtime test file and the full server/protocol test suites.
- Run extension tests and lint, then the complete Linux/PostgreSQL and Windows CI matrix after GitHub Actions resources are confirmed available.
- Exercise the failure path against PostgreSQL, including a transaction timeout and a retry after gateway reconnect. The in-memory realtime regression is not a substitute for the PostgreSQL integration test.

**No CI workflow was dispatched. No PR was opened, merged, or published.** The changes remain isolated on the preparation branch and are not included in PR #111.
