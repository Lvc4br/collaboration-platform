# Document Protocol v1

Status: implemented as a validated protocol contract; not yet connected to the WebSocket gateway or VS Code editor adapter.

## Envelope

Document messages use the existing versioned envelope:

- `protocolVersion`: currently `1`
- `messageId`: unique message identifier
- `sessionId`: session scope, authenticated and checked by the server
- `senderId`: sender identity; server must derive the effective identity from the authenticated connection
- `sentAt`: canonical ISO-8601 timestamp
- `type`: document message type
- `payload`: type-specific validated object

The server must not trust client-supplied `senderId`, role, session membership, or document ownership. Validation is not authorization.

## Message types

| Type | Payload | Direction / purpose |
| --- | --- | --- |
| `document.open` | `documentId`, optional `path` | Client requests access to a document |
| `document.sync.request` | `documentId`, `stateVectorBase64` | Client requests missing state |
| `document.sync.response` | `documentId`, `stateVectorBase64`, `updateBase64` | Server returns bounded state |
| `document.update` | `documentId`, `updateBase64`, `clientSequence` | Client submits a CRDT update |
| `document.awareness` | `documentId`, bounded `state` | Ephemeral cursor/selection presence |
| `document.close` | `documentId` | Client releases document subscription |

Document IDs use a restricted identifier format. Paths are optional metadata at this stage; canonical path resolution, workspace allowlists, and path traversal defenses must be implemented in the server before path-based access is enabled.

## Resource limits

- Binary document updates: at most 64 KiB.
- Binary state vectors: at most 64 KiB.
- Base64 input is syntax-checked and size-checked before it reaches a decoder.
- Client sequence values must be non-negative safe integers.
- Awareness coordinates must be non-negative integers.

The limits are protocol validation ceilings, not throughput controls. The gateway must separately enforce per-connection rate limits, aggregate room fan-out limits, message queue bounds, and authorization on every operation.

## Security requirements before transport integration

1. Derive participant identity and role from the authenticated socket.
2. Bind every document ID to exactly one session and server-side document record.
3. Reject viewer writes and all cross-session document references.
4. Authorize open, sync, update, awareness, and close independently.
5. Revalidate authorization after role changes and token revocation.
6. Keep awareness ephemeral; never store it as durable document state.
7. Do not write remote edits to the filesystem in this milestone.
8. Require explicit document sharing; never share the whole workspace automatically.

## Current implementation boundary

The protocol package validates envelope structure and document payload shape. It does not decode Yjs updates, authenticate sockets, authorize document access, persist updates, or broadcast messages. Those responsibilities belong to subsequent server and editor-adapter work.
