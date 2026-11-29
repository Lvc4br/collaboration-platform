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

Supported message families currently cover session join/leave/close, presence, document updates, permission notifications, and protocol errors.

## Security boundary

Validation checks message shape and basic limits only. It does **not** authenticate a sender, authorize an action, prevent replay, or establish trust. The server must authenticate the connection, authorize every operation against current session state, enforce rate/size limits, and apply replay/idempotency controls.

Document updates carry opaque base64-encoded CRDT bytes. This package does not execute or interpret them.
