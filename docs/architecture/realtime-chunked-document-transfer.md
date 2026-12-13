# Realtime chunked document transfer

The realtime gateway transfers Yjs document state over authenticated WebSocket connections without placing large payloads in a single frame.

## Inbound flow

1. The participant must have opened and subscribed to the document.
2. `document.transfer.start` reserves bounded per-connection memory and declares the transfer UUID, document ID, byte length, chunk size, and SHA-256 digest.
3. `document.transfer.chunk` accepts canonical base64 chunks (maximum 48 KiB raw), including out-of-order arrival and identical retries. Repeating `document.transfer.start` with the same transfer ID and identical declaration resumes the existing bounded reservation; replays of already received chunks are accepted only when their bytes match exactly, including after checksum verification while a durable write is retried. Reusing the ID with a different document, size, chunk size, or digest is rejected.
4. `document.transfer.complete` verifies the payload and digest without releasing the assembled buffer. The gateway merges it into a temporary Yjs document, then atomically stores a full snapshot and idempotency receipt against the current durable sequence.
5. The completed update is relayed to other sockets subscribed to the same document using a separate outbound transfer.
6. Only after the snapshot transaction succeeds does the gateway commit the assembler reservation, request outbox dispatch, send `document.transfer.ack` when the socket is still open, and update the live replica. A transient persistence failure leaves the verified transfer retryable and re-arms a bounded inactivity timeout. The sender may replay the complete start/chunk/complete sequence with the same ID after an uncertain send or transient storage error; the assembler treats this as an idempotent replay rather than allocating duplicate memory. While a persistence attempt is in flight, the transfer remains reserved and is released by commit, terminal rejection, explicit abort, disconnect, or gateway shutdown. If the sender disconnects after durable persistence has begun, closing its per-socket assembler releases the reservation but does not cancel the database transaction already in progress: on success the gateway still updates its replica and dispatches the committed event, while the disconnected sender recovers the missing ACK by replaying the same operation ID after reconnect. Checksum failure, document close, and inactivity timeout also release reserved memory.

Viewer participants cannot start, append, or complete document writes. Client-originated transfer metadata containing the server-only sync state vector is rejected.

## Outbound and reconnect synchronization

Large `document.open` snapshots and `document.sync.request` responses use the same chunked transfer protocol. The `document.transfer.start` envelope can include a bounded `syncStateVectorBase64` value so the VS Code client can associate the completed update with the server state vector used for reconciliation.

The VS Code transfer receiver verifies the complete payload before the document-sync manager applies it to Yjs. On reconnect, the manager compares local pending updates with the latest server state vector and retries unacknowledged local changes. Transfers do not resume across a new WebSocket connection; the client restarts synchronization from the current state.

## Persistence

The repository `storeSnapshot` operation uses a row lock and expected sequence in PostgreSQL. Each accepted full-snapshot transfer allocates its durable revision from the same PostgreSQL sequence generator used by incremental journal updates, even though it replaces the journal with a snapshot. This makes competing snapshots based on the same prior revision mutually exclusive and guarantees that later incremental updates cannot receive a sequence lower than the snapshot revision. The BIGSERIAL allocator is shared across all documents, so revision values are monotonic per document but are not guaranteed to be contiguous; clients must compare server-issued revisions rather than incrementing them locally. It stores the full merged snapshot and removes represented journal rows in the same transaction. A transfer UUID is recorded as an idempotency receipt; retrying the same UUID with different update bytes is rejected. The in-memory implementation mirrors these semantics for tests and development.

## Limits and backpressure

- 16 MiB maximum assembled transfer; two active transfers per connection and 16 MiB aggregate reservation.
- 48 KiB maximum raw chunk.
- 30-second inactivity expiry.
- 8 starts, 400 chunks, and 32 control operations per minute per connection.
- Outbound chunks are sent sequentially and each WebSocket send is awaited. A send blocked for five seconds closes the slow peer with code 1013. The buffered socket queue is capped at 2 MiB.
- The normal single-frame document update limit remains 64 KiB.

## Current boundaries

PostgreSQL-backed cross-gateway participant presence, document commit fan-out, and durable outbox coordination are implemented. Each gateway still owns its local sockets and Yjs cache. Large byte transfers do not resume chunk-by-chunk across a new WebSocket; the client re-synchronizes from durable state and replays unacknowledged operations with their idempotency IDs. Shared-terminal relay remains gateway-local and pipe-based; true PTY support, debugger/port forwarding, broader production operations, and Marketplace release hardening remain future work.
