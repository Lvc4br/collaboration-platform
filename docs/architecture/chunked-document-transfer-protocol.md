# Chunked document transfer protocol

Protocol v1 defines four bounded lifecycle messages for document payloads that cannot fit in a normal synchronization frame:

- `document.transfer.start`: declares a UUID transfer ID, document ID, total byte length, raw chunk size, and SHA-256 digest.
- `document.transfer.chunk`: carries a zero-based chunk index and canonical base64 bytes.
- `document.transfer.complete`: requests final assembly and checksum verification.
- `document.transfer.abort`: releases an incomplete transfer.

## Limits

- Maximum assembled payload: 16 MiB.
- Maximum raw chunk: 48 KiB (base64 expands to at most 64 KiB).
- Transfer IDs are UUIDs; document IDs use the existing safe identifier grammar.
- Total length and chunk size must be positive safe integers. The receiver checks exact chunk lengths, duplicate consistency, total received bytes, and SHA-256 before exposing the assembled bytes.
- A transfer is scoped to the authenticated connection and an already-open document. The gateway integration must additionally enforce editor permissions, expiry, bounded concurrent transfers, cleanup on disconnect, persistence-before-broadcast, and bounded outbound queues.

These schemas define the wire contract only. They do not claim that WebSocket routing or outbound streaming is implemented in this change.
