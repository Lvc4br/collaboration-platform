# Chunked document transfer protocol

Protocol v1 defines bounded lifecycle and acknowledgement messages for document payloads that cannot fit in a normal synchronization frame:

- `document.transfer.start`: declares a UUID transfer ID, document ID, total byte length, raw chunk size, and SHA-256 digest.
- `document.transfer.chunk`: carries a zero-based chunk index and canonical base64 bytes.
- `document.transfer.complete`: requests final assembly and checksum verification.
- `document.transfer.abort`: releases an incomplete transfer.
- `document.transfer.ack`: confirms the durable commit of a completed transfer.
- `protocol.error` with optional `transferId`: correlates a transfer rejection with the sender's pending operation.

## Limits

- Maximum assembled payload: 16 MiB.
- Maximum raw chunk: 48 KiB (base64 expands to at most 64 KiB).
- Transfer IDs are UUIDs; document IDs use the existing safe identifier grammar.
- Total length and chunk size must be positive safe integers. The receiver checks exact chunk lengths, duplicate consistency, total received bytes, and SHA-256 before exposing the assembled bytes.
- A transfer is scoped to the authenticated connection and an already-open document. The integrated gateway enforces editor permissions, expiry, bounded concurrent transfers, cleanup on disconnect, persistence-before-ACK/broadcast, and bounded outbound queues.
- Repeated starts with the same ID are accepted only when all declaration fields match. Replayed chunks must be byte-identical; a completed transfer cannot accept new chunk data. Full transfer replay after transient persistence failure reuses the stable transfer ID and is idempotent.

The wire contract is implemented in the server gateway and VS Code adapter on the current feature branch. Automated tests cover assembly, replay, persistence retry, and realtime fan-out; current-head test execution and production acceptance remain pending.
