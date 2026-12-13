# Document Protocol v1

Status: implemented and integrated with the authenticated WebSocket gateway and VS Code document-sync adapter. This document describes the v1 wire contract; deployment and production acceptance remain separate gates.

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
| `document.update` | `documentId`, `updateBase64`, `clientSequence`, `operationId` | Client submits an idempotent CRDT update |
| `document.update.ack` | `documentId`, `operationId`, `serverSequence` | Server confirms durable commit |
| `document.update.rejected` | `documentId`, `operationId`, `code`, `message` | Server rejects a specific update |
| `document.transfer.start` | `documentId`, `transferId`, `totalBytes`, `chunkSize`, `sha256` | Start a bounded large-document transfer |
| `document.transfer.chunk` | `documentId`, `transferId`, `chunkIndex`, `dataBase64` | Send one transfer chunk |
| `document.transfer.complete` | `documentId`, `transferId` | Verify and commit the assembled transfer |
| `document.transfer.ack` | `documentId`, `transferId` | Server confirms durable transfer commit |
| `document.transfer.abort` | `documentId`, `transferId` | Abort and release an incomplete transfer |
| `document.awareness` | `documentId`, bounded `state` | Ephemeral cursor/selection presence |
| `document.close` | `documentId` | Client releases document subscription |
| `protocol.error` | `code`, `message`, optional `transferId` or `operationId` (mutually exclusive) | Server reports a protocol/operation error; transfer ID correlates a large-transfer failure with the pending operation |

Document IDs use a restricted identifier format. Paths are optional metadata at this stage; canonical path resolution, workspace allowlists, and path traversal defenses must be implemented in the server before path-based access is enabled.

## Resource limits

- Normal single-frame document updates: at most 64 KiB.
- Large document transfer payloads: at most 16 MiB, in chunks of at most 48 KiB raw bytes.
- Binary state vectors: at most 64 KiB.
- Transfer IDs are UUIDs; retries may reuse an ID only with an identical declaration and byte-identical chunks.
- Base64 input is syntax-checked and size-checked before it reaches a decoder.
- Client sequence values must be non-negative safe integers.
- Awareness coordinates must be non-negative integers.

The limits are protocol validation ceilings, not throughput controls. The gateway must separately enforce per-connection rate limits, aggregate room fan-out limits, message queue bounds, and authorization on every operation.

## Security properties enforced by the integrated transport

1. Derive participant identity and role from the authenticated socket.
2. Bind every document ID to exactly one session and server-side document record.
3. Reject viewer writes and all cross-session document references.
4. Authorize open, sync, update, awareness, and close independently.
5. Revalidate authorization after role changes and token revocation.
6. Keep awareness ephemeral; never store it as durable document state.
7. Do not write remote edits to the filesystem in this milestone.
8. Require explicit document sharing; never share the whole workspace automatically.

## Current implementation boundary

The protocol package validates envelope structure and payload shape. The realtime gateway authenticates sockets, derives participant identity, authorizes document access, enforces transfer limits, persists updates before ACK, and broadcasts committed state. The VS Code adapter applies received Yjs updates and maintains a local recovery journal. The contract does not imply that every editor adapter, production deployment, or Marketplace release is complete.
