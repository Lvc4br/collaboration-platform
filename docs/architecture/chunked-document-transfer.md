# Chunked document transfer

Status: bounded transfer primitive and server WebSocket receive/relay integration implemented; editor SDK integration and large initial snapshot synchronization remain subsequent work.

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

The assembler remains transport-independent. The WebSocket gateway now requires an authenticated socket and an already-open document for every transfer event, rejects viewer writes, verifies complete payloads before Yjs application, persists before broadcasting, and releases reservations on abort, document close, timeout, or disconnect. Outbound update broadcasts use the same bounded chunk contract and a 1 MiB buffered-data ceiling; a client that cannot drain within five seconds is closed with code 1013. The journal accepts a single transfer update up to 16 MiB.

## Next integration

The next change adds validated transfer envelopes and gateway routing. It must preserve the current 96 KiB WebSocket frame cap, apply verified payload through existing Yjs validation paths, and stream responses with bounded send queues rather than emitting one large JSON envelope.
