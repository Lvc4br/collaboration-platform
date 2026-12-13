# Sender disconnect during durable transfer commit

**Date:** 2026-12-13  
**Branch:** `prep/marketplace-package-fixes`  
**Execution status:** correction and realtime regression test committed; automated execution is pending because the repository has no local checkout in this work session and GitHub Actions is frozen by the user's explicit instruction.

## Finding

A large transfer is assembled and verified before the gateway starts the durable snapshot transaction. The transaction uses an independent verified byte array, but the per-socket `DocumentTransferAssembler` is closed when the sender disconnects. After the database transaction succeeds, the previous code unconditionally called `socket.transferAssembler.commit()`. Because the close handler had already released and removed the transfer reservation, this cleanup call could throw and interrupt the remaining success path: local replica update, outbox dispatch request, and peer fan-out.

The durable database write could therefore succeed while the gateway's in-memory replica and currently connected peers were not advanced by that operation. The sender had no ACK because it had disconnected, and a retry after reconnect was required to reconcile the state.

## Correction

- The gateway still treats a failed assembler commit as an error while the socket remains open.
- If the sender socket has already closed, the assembler reservation is already released by the close path; the gateway now continues the successful durable-commit path instead of treating cleanup as a failed database write.
- Outbox dispatch is requested and the gateway replica is updated after the successful transaction, even if the original sender has disconnected.
- ACK delivery remains conditional on the socket being open; the sender's durable local journal and idempotent operation ID allow it to recover the missing ACK after reconnect.

## Regression coverage authored

A realtime test blocks `storeSnapshot`, disconnects the sender while persistence is in flight, then releases the transaction. It verifies that the remaining observer receives the outbound chunked update with a valid SHA-256 digest and that the stored snapshot contains the complete Yjs text.

The test is authored but not executed. It requires the focused realtime suite and the PostgreSQL integration suite after CI resources return.

## Files changed

- `apps/server/src/realtime.js`
- `apps/server/test/realtime.test.mjs`
- `docs/architecture/realtime-chunked-document-transfer.md`
- `apps/vscode-extension/CHANGELOG.md`

## Remaining validation

- Execute the new sender-disconnect realtime regression.
- Exercise the same condition against PostgreSQL and the multi-gateway outbox.
- Confirm reconnect replay of the same transfer ID after the sender misses the ACK.
- Run the complete realtime, persistence, protocol, and extension suites when CI/CD resources are restored.

No Actions, remote builds, deployments, PRs, merges, tags, or releases were triggered.
