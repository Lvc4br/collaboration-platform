# Large document transfer replay audit

**Date:** 2026-12-13  
**Branch:** `prep/marketplace-package-fixes`  
**Audited HEAD:** `38bfb4822db8452dbfff6faacf11bd7bd602b861`  
**Execution status:** source and regression tests committed; tests have not been executed. GitHub Actions remains frozen by the user's explicit resource constraint, and no local checkout is available in this work session.

## Finding

The sender retries a large Yjs operation with the same idempotency operation ID after an uncertain send or a transient persistence failure. It restarts the wire sequence from `document.transfer.start`, then replays all chunks, then sends `document.transfer.complete`.

The server assembler previously rejected a repeated start even when it declared the exact same transfer. It also rejected chunks once a transfer had been checksum-verified and retained for a retryable persistence attempt. This meant the server's documented retryable transfer state could not accept the client's full replay sequence. Retrying only `complete` worked in a narrow case, but did not match the client's actual full-stream retry behavior.

## Implemented correction

- Repeating `document.transfer.start` with the same transfer ID and identical document ID, byte length, chunk size, and SHA-256 digest resumes the existing reservation.
- A repeated ID with any changed declaration is rejected.
- Replayed chunks are accepted only when their bytes exactly match the previously received chunk. Conflicting bytes are rejected.
- A checksum-verified transfer may accept identical duplicate chunks during the bounded persistence retry window, but it cannot accept new chunk data.
- Replays refresh bounded inactivity expiry without allocating a second reservation or changing the verified payload.
- Initial and resumed start responses expose a consistent typed state (`resumed`, `receivedChunks`, and `completed`).
- The server realtime regression now retries the complete start/chunk/complete sequence after a transient snapshot persistence failure, rather than retrying only `complete`.

## Regression coverage authored

1. Resume an incomplete transfer using an identical declaration and replay already received chunks.
2. Replay the full transfer after checksum verification and a simulated failed persistence attempt.
3. Reject a transfer ID reused with a different digest/declaration.
4. Exercise the complete start/chunk/complete retry sequence through the realtime gateway after a transient storage failure.

The source-level checks confirm the resume path, declaration comparison, byte-identical duplicate handling, completed-transfer guard, type declarations, and presence of all regression cases. This is static inspection only; it is not evidence that the tests pass at runtime.

## Files changed

- `packages/protocol/src/document-transfer.js`
- `packages/protocol/src/document-transfer.d.ts`
- `tests/document-transfer.test.mjs`
- `apps/server/test/realtime.test.mjs`
- `docs/architecture/realtime-chunked-document-transfer.md`

## Validation still required

- Run `node --test tests/document-transfer.test.mjs`.
- Run the focused realtime test: `node --test apps/server/test/realtime.test.mjs`.
- Run the full server, persistence, protocol, and extension test suites.
- Exercise transient PostgreSQL failure and retry against a real PostgreSQL instance.
- Verify reconnect behavior with two live clients and network interruption at each transfer phase.

## CI/CD constraint

No GitHub Actions, remote builds, deployments, PRs, merges, tags, or Marketplace publication were initiated. Continue static review and test authoring until the user confirms CI/CD resources have returned.


## Correlated operation failures

A further latency issue existed on the failure path: the sender awaited a transfer ACK for up to 15 seconds, while server-side transfer failures were emitted as generic `protocol.error` messages without the transfer ID. The extension could not immediately settle the matching pending ACK. The gateway now includes the validated transfer ID in transfer-specific protocol errors (including rate-limit, role, assembler, and persistence failures). The protocol validator accepts only `code`, `message`, and one optional UUID correlation field: `operationId` for a normal document update or `transferId` for a large transfer. Both cannot be present together. The extension resolves only the pending ACK owned by the same socket and matching operation ID. This avoids waiting for the full ACK timeout and does not allow stale sockets to settle current operations.

Regression coverage now asserts the transfer ID on a transient realtime persistence failure, checks the extension's socket-scoped error settlement, and validates both legacy and correlated protocol.error envelopes while rejecting malformed IDs and unknown fields. These tests are authored, not executed.
