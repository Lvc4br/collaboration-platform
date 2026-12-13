# @collaboration-platform/protocol

Editor-neutral, versioned message contracts for the collaboration platform.

## Current contract

Protocol version 1 defines envelopes with:
- `protocolVersion`
- `messageId`
- `sessionId`
- `senderId`
- `sentAt`
- `type`
- `payload`

Validated message families cover session join/leave/close, presence, document open/sync/update/awareness, durable update ACK/rejection, chunked document transfer and transfer ACK, permission notifications, the host-approved terminal pilot, and protocol errors. The initial `session.snapshot` WebSocket handshake is typed separately as `RealtimeSessionSnapshot` because it is a bootstrap payload rather than a standard protocol envelope.

## Security boundary

Validation checks message shape and basic limits only. It does **not** authenticate a sender, authorize an action, prevent replay, or establish trust. The server must authenticate the connection, authorize every operation against current session state, enforce rate/size limits, and apply replay/idempotency controls.

Document updates carry opaque base64-encoded CRDT bytes. Client-originated updates use `clientSequence`; server fan-out uses the committed durable `serverSequence`. The two fields are mutually exclusive so clients can distinguish their own operation ordering from the server's document journal position. This package does not execute or interpret CRDT bytes. The TypeScript declarations in `src/index.d.ts` mirror the runtime validators, including operation-correlated `protocol.error` payloads for updates and transfers; they are part of the editor-neutral client contract.
