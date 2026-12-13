# Realtime Transport Design

Historical design note: this file records the initial authenticated WebSocket presence milestone. Its original implementation boundary and next-step list are superseded by the current architecture and implementation log. For current capabilities, see `docs/architecture/overview.md`, `docs/architecture/distributed-presence.md`, and `docs/architecture/durable-document-storage.md`.

## Implemented transport

- WebSocket endpoint: `/v1/realtime`.
- Bearer token is sent in the HTTP Upgrade `Authorization` header, never in the URL.
- Server hashes the supplied token and resolves the session/participant through the repository.
- The server rejects invalid, revoked, inactive, or missing participant credentials before upgrading.
- Connections are assigned to an in-process room based on the authenticated session identity.
- A connection receives a `session.snapshot` with online participants.
- First connection for a participant broadcasts `session.join`.
- Last connection for a participant broadcasts `session.leave`.
- Multiple connections for the same participant are reference-counted.
- Server sends WebSocket ping frames and terminates peers that fail heartbeat checks.
- Message payload size is limited to 8 KiB and binary frames are rejected.

## Implemented event types

Server to client:
- `session.snapshot`: initial authoritative online participant snapshot.
- `session.join`: participant became online.
- `session.leave`: participant became offline.
- `presence.update`: allowlisted presence state event.

Client to server:
- `presence.update`: currently accepts `active`, `idle`, or `focused`; client identity is always derived from the authenticated socket, never from a supplied sender ID.

## Extension behavior

The VS Code extension:
- Connects after session creation or join.
- Uses the token from VS Code SecretStorage in the Upgrade Authorization header.
- Displays connecting, connected, reconnecting, and offline status.
- Populates the Participants view from the server snapshot and join/leave events.
- Reconnects with exponential backoff capped at 30 seconds.
- Restores the connection for a previously stored session after extension activation.

## Current boundaries and limitations

- Presence rooms are in-memory and single-process.
- Presence is not persisted and is rebuilt after restart.
- No Redis or multi-instance fan-out is implemented.
- No document content, Yjs updates, cursor positions, terminal input, filesystem data, or execution requests are transported.
- Rate limiting beyond message-size and heartbeat controls is not yet implemented.
- Revocation of a token while a socket is already connected needs explicit active-connection invalidation in a later hardening pass.
- Reconnect uses the existing token; account identity and refresh tokens do not exist yet.

## Next design steps

1. Add server-side event rate limiting and active-token revocation handling.
2. Add presence state updates from editor focus/idle state.
3. Add cross-session isolation and multiple-device integration tests.
4. Evaluate Yjs document synchronization as a separate protocol and security milestone.
5. Add reconnect/state recovery semantics before enabling shared document edits.
