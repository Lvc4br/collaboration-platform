# Chunked document transfer

Status: bounded transfer/reassembly, authenticated WebSocket routing, VS Code integration, persistence-before-ACK, and retry semantics are implemented on the current feature branch. Current-head automated execution and production acceptance remain pending.

## Why

Yjs snapshots and sync responses can exceed the current 64 KiB update ceiling. A single large JSON/base64 WebSocket message would bypass the existing bounded-frame design. Chunking must preserve per-message limits and prevent unbounded memory allocation.

## Transfer contract

A transfer is scoped to one authenticated socket and one already-authorized document subscription.

1. document.transfer.start declares a UUID transferId, documentId, exact totalBytes, chunkSize, and SHA-256 digest.
2. document.transfer.chunk carries transferId, documentId, zero-based chunkIndex, and canonical base64 data.
3. document.transfer.complete requests finalization. The receiver verifies all expected chunks, exact aggregate byte count, and SHA-256 before exposing reconstructed bytes.
4. document.transfer.abort releases the transfer reservation.

Chunks may arrive out of order. Identical duplicates are idempotent; conflicting duplicates are rejected. Missing chunks keep the transfer incomplete. Partial bytes must never be applied to Yjs or persisted.

## Safety limits

- Maximum reconstructed payload: 16 MiB.
- Maximum raw chunk: 48 KiB, keeping base64 below the existing 64 KiB update frame ceiling.
- At most two active transfers per assembler/socket.
- Aggregate reserved memory capped at 16 MiB per assembler/socket.
- Transfer expires after 30 seconds.
- UUID transfer IDs and restricted document identifiers.
- Canonical base64, exact per-index chunk lengths, and SHA-256 verification.
- Checksum failure, abort, timeout, and socket close release reserved memory.
- A new WebSocket connection does not continue from the last received chunk. The client restarts the full transfer on the new socket using the same stable operation/transfer ID; the new per-socket assembler starts a fresh bounded reservation and durable idempotency receipts prevent duplicate document application.

The assembler is deliberately independent of WebSocket and Yjs. The integrated gateway enforces document subscription and editor role on every transfer operation, rejects client-originated server sync messages, rate-limits starts/chunks, applies backpressure, and caps outbound queues. A repeated start on the same socket resumes only an identical declaration; identical chunks may be replayed, while conflicting bytes or changed declarations fail closed. Verified buffers remain reserved until durable commit or bounded cleanup.

## Remaining validation

- Execute protocol, realtime, extension, and PostgreSQL integration tests on the current release candidate.
- Exercise partial-send retry, full replay after transient database failure, sender disconnect during persistence, and reconnect replay on real WebSockets.
- Confirm memory reservations are released on commit, terminal rejection, abort, timeout, disconnect, and gateway shutdown.
- Verify the same idempotency behavior against PostgreSQL across two gateways.
