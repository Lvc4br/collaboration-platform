# @collaboration-platform/server

Pre-alpha local collaboration API and realtime presence transport.

## Run

From the repository root:

```bash
npm install
npm run start --workspace @collaboration-platform/server
```

The server binds to `127.0.0.1:4317` by default. Set `PORT` to change the port.

## HTTP endpoints

- `GET /health`
- `POST /v1/sessions` — JSON: `{ "displayName": "Host" }`
- `POST /v1/sessions/:id/join` — JSON: `{ "displayName": "Guest", "inviteToken": "..." }`
- `GET /v1/sessions/:id` — bearer access token required
- `PATCH /v1/sessions/:id/participants/:participantId` — owner token; role `editor` or `viewer`
- `DELETE /v1/sessions/:id/participants/me` — leave session

## WebSocket endpoint

Connect to `ws://127.0.0.1:4317/v1/realtime` after creating or joining a session. Send the access token in the HTTP Upgrade `Authorization: Bearer <token>` header. Do not put tokens in query strings.

The server authenticates the token, derives the participant and session identity, and sends an initial `session.snapshot`. Other participants' online/offline transitions are broadcast as `session.join` and `session.leave` envelopes. Presence is in-memory, single-process, and not durable.

The initial transport has an 8 KiB frame limit, rejects binary frames, and uses ping/pong heartbeats. The VS Code extension manages connection status and bounded reconnect.

## Persistence

The default local entry point uses in-memory storage. A PostgreSQL adapter/schema exists; bootstrap and migration wiring is tracked in a separate pull request and must be reviewed before use.

## Limitations and safety

This is not a production service:
- No collaborative document synchronization, Yjs, remote cursors, or selections.
- No account system, refresh tokens, distributed rate limiting, or durable audit log.
- Existing WebSocket connections are not yet actively invalidated on token revocation.
- Realtime fan-out is in-process only and does not work across multiple server instances.
- No terminal, filesystem, debugger, or remote execution endpoint exists.
- Bind is loopback-only. Do not expose this server to a network or deploy it publicly.
