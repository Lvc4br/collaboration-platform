# Realtime Transport Design — Proposal

Status: proposed design; implementation is tracked in the realtime milestone.

## Goals

1. Authenticate every realtime connection with the existing session access token.
2. Scope every connection and event to exactly one authorized session.
3. Broadcast presence changes without exposing bearer tokens.
4. Validate event names and payloads at the server boundary.
5. Support multiple extension clients connected to one server process.
6. Define heartbeat, disconnect cleanup, message limits, and reconnect semantics before document sync.

## First transport slice

Use a WebSocket endpoint on the existing local server. The initial version is a single-process transport; it is not a horizontally scalable relay.

The extension will connect only after it has created or joined a session and has a session access token in SecretStorage. Credentials must not be placed in query strings, URLs, logs, or telemetry. Prefer an authorization header during the WebSocket upgrade where supported by the chosen client implementation.

## Proposed event envelope

All server/client events carry:
- `protocolVersion`: explicit version identifier.
- `type`: allowlisted event type.
- `eventId`: unique event identifier for diagnostics/deduplication.
- `sessionId`: the target session.
- `sentAt`: server/client timestamp with documented semantics.
- `payload`: type-specific validated object.

Never trust a client-supplied `participantId` as identity. The server derives participant identity from the authenticated access token.

## Initial event types

Client to server:
- `presence:heartbeat`
- `presence:update` (display metadata only; no privilege changes)
- `session:sync-request` (metadata snapshot request)

Server to client:
- `session:snapshot`
- `presence:joined`
- `presence:left`
- `presence:updated`
- `server:error`

No document content, terminal input, filesystem data, or execution request is part of this first slice.

## Authorization and validation

- Authenticate the token during connection establishment.
- Resolve token hash to session and participant identity using the repository.
- Reject a connection if the session/participant is missing or revoked.
- Bind the socket to the resolved session; ignore or reject client attempts to switch session.
- Validate every incoming message against a strict schema and allowlist.
- Set maximum frame/message sizes and rate limits.
- Do not broadcast access tokens, invite tokens, or other credentials.
- Ensure one session cannot observe another session's events.
- Close sockets when their participant leaves or their token is revoked.

## Presence lifecycle

- A successful authenticated connection marks the participant online.
- Heartbeats refresh liveness.
- A clean close or heartbeat timeout marks the participant offline.
- Presence is ephemeral in the first iteration and rebuilt after server restart.
- Multiple tabs/devices for one participant require connection counting before declaring offline.

## Reconnect semantics

- Client reconnect uses the same access token only while it remains valid.
- On reconnect, server sends a fresh authoritative session/presence snapshot.
- Client must treat the snapshot as authoritative rather than replaying stale local presence.
- Backoff should be bounded with jitter; avoid tight reconnect loops.
- Document synchronization and CRDT state recovery are explicitly out of scope for this slice.

## Scaling boundary

The first implementation uses in-process session rooms. A future multi-instance deployment will need a shared fan-out mechanism (for example Redis Pub/Sub) or a dedicated realtime gateway. Do not add Redis before a measured requirement exists.

## Acceptance tests

- Valid participant connects and receives a session snapshot.
- Invalid, revoked, or cross-session credentials are rejected.
- A join/leave event reaches only peers in the same session.
- One participant disconnect does not mark another participant offline.
- Oversized, malformed, unknown, and over-rate messages are rejected.
- Socket close cleans up presence.
- Server shutdown closes active sockets cleanly.
