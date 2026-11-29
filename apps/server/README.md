# @collaboration-platform/server

Initial local-only HTTP API for session lifecycle experiments.

## Run

From the repository root:

```bash
npm run start --workspace @collaboration-platform/server
```

The server binds to `127.0.0.1:4317` by default. Set `PORT` to change the port.

## Endpoints

- `GET /health`
- `POST /v1/sessions` — JSON: `{ "displayName": "Host" }`
- `POST /v1/sessions/:id/join` — JSON: `{ "displayName": "Guest", "inviteToken": "..." }`
- `GET /v1/sessions/:id` — requires `Authorization: Bearer <accessToken>`
- `PATCH /v1/sessions/:id/participants/:participantId` — owner token; JSON role `editor` or `viewer`
- `DELETE /v1/sessions/:id/participants/me` — leave session

## Persistence boundary

The server accepts a repository implementation through `createCollaborationServer({ repository })`. It defaults to in-memory storage. A PostgreSQL adapter and initial migration are available in `@collaboration-platform/persistence`, but the default bootstrap does not connect to PostgreSQL yet.

## Explicit limitations

This is a development prototype, not a production service:
- Default state is in memory and disappears on restart.
- There is no user account system, durable storage in the default bootstrap, TLS termination, distributed rate limiting, or audit persistence.
- Invitations are bearer secrets; do not publish them.
- Bind is loopback-only. Do not expose this server to a network or deploy it publicly.
- No WebSocket, CRDT sync, terminal, filesystem, or remote execution endpoint exists.
