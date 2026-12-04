# Chunked document transfer

Status: bounded transfer/reassembly primitive implemented; WebSocket routing and editor SDK integration remain subsequent work.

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

The next change adds validated transfer envelopes and gateway routing. It must preserve the current 96 KiB WebSocket frame cap, apply verified payload through existing Yjs validation paths, and stream responses with bounded send queues rather than emitting one large JSON envelope.
