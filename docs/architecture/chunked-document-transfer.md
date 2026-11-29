# Chunked document transfer

Status: bounded transfer/reassembly, authenticated inbound/outbound WebSocket transfer, and initial VS Code Yjs text-document synchronization implemented; production hardening and cross-instance streaming remain subsequent work.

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
- No resume across reconnects in v1; sender restarts with a new transfer ID.

The assembler is deliberately independent of WebSocket and Yjs. The gateway must enforce document subscription and editor role on every transfer operation, reject client-originated server sync messages, rate-limit starts/chunks, apply backpressure, and cap outbound queues before transport integration.

## Next integration

The gateway now accepts transfer start/chunk/complete/abort only from an authenticated socket that has opened the target document. Viewer writes are rejected. The assembler verifies the complete SHA-256 payload before the gateway merges the incoming Yjs snapshot with its current replica and persists the merged snapshot through the repository compaction transaction. A failed persistence operation does not mutate the in-memory replica. Per-socket transfer state is released on disconnect. Slow sockets are closed when their outbound buffer exceeds 1 MiB.

The gateway now streams large initial snapshots and incremental sync responses using start/chunk/complete envelopes. Each raw chunk is at most 48 KiB. Before each frame, the sender waits until the socket buffered amount falls below 256 KiB; a transfer closes the socket with code 1013 if this does not recover within 30 seconds. The general socket safety ceiling remains 1 MiB. A failed/closed send stops the transfer rather than queuing the remaining payload.

Still outstanding: VS Code/editor client reassembly and application of outbound transfer messages, explicit transfer acknowledgements/retries, cross-instance fan-out, and resumable transfers. The current gateway bounds per-socket buffered output, but the editor extension must implement the matching assembler before large document opens work end-to-end in the UI.


## VS Code receiver

The VS Code extension accepts server frames up to the gateway's 96 KiB frame ceiling and includes a bounded per-connection transfer receiver. It validates transfer identifiers, document identifiers, byte/chunk limits, canonical base64, duplicate consistency, exact reconstructed length, and SHA-256 before handing complete bytes to its callback. Partial transfer memory is released on timeout or socket close.

The VS Code extension now binds open text documents to stable session-scoped Yjs document IDs, opens and closes document subscriptions, applies remote sync responses/updates/transfers to the editor, and publishes local edits. Local changes made while the initial sync is pending are queued and reconciled after the initial state arrives. Large local Yjs updates use the same bounded chunk transfer protocol. Viewer clients do not publish local document edits.

This is the first editor synchronization implementation, not a production-complete collaboration experience. Cursor/selection awareness, conflict-focused UX, robust offline edit queueing, transfer acknowledgements/retries, reconnect race testing, and multi-instance fan-out remain outstanding.
