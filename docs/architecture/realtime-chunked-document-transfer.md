# Realtime chunked document transfer

The realtime gateway accepts large Yjs updates over the authenticated WebSocket connection without placing the full payload in one frame.

## Inbound flow

1. The participant must have opened and subscribed to the document.
2. `document.transfer.start` reserves bounded per-connection memory and declares the transfer UUID, document ID, byte length, chunk size, and SHA-256 digest.
3. `document.transfer.chunk` accepts canonical base64 chunks (maximum 48 KiB raw), including out-of-order arrival and identical retries.
4. `document.transfer.complete` verifies the payload and digest. The gateway merges it into a temporary Yjs document, then atomically stores a full snapshot against the current durable sequence before mutating the live replica or notifying subscribers.
5. `document.transfer.abort`, document close, disconnect, timeout, checksum failure, or gateway shutdown releases reserved memory.

Viewer participants cannot start, append, or complete document writes. Transfers are connection-scoped and bound to a document already subscribed by that connection.

## Persistence

The repository `storeSnapshot` operation uses a row lock and expected sequence in PostgreSQL. It stores the full merged snapshot and removes represented journal rows in the same transaction. A transfer UUID is recorded as an idempotency receipt; retrying the same UUID with different snapshot bytes is rejected. The in-memory implementation mirrors these semantics for tests and development.

## Limits and backpressure

- 16 MiB maximum assembled transfer; two active transfers per connection and 16 MiB aggregate reservation.
- 48 KiB maximum raw chunk.
- 30-second inactivity expiry.
- 8 starts, 400 chunks, and 32 control operations per minute per connection.
- Outbound chunks are sent sequentially and each WebSocket send is awaited. A send blocked for five seconds closes the slow peer with code 1013. The buffered socket queue is capped at 2 MiB.
- The normal single-frame document update limit remains 64 KiB.

## Current boundaries

This gateway can relay a large update to currently subscribed peers as chunked frames. Initial `document.open` and `document.sync.request` responses still use the existing 64 KiB response limit; reconnect-time large-state sync negotiation and resumable transfer across reconnects remain future work. Multi-instance pub/sub and distributed presence are also not implemented.
