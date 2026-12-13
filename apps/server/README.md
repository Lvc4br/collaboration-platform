# @collaboration-platform/server

Initial local-only HTTP API for session lifecycle experiments.

## Run

From the repository root:

```bash
npm install
npm run start --workspace @collaboration-platform/server
```

The server binds to `127.0.0.1:4317` by default. Set `PORT` to change the port.

Without `DATABASE_URL`, the server uses in-memory storage. To enable PostgreSQL, set `DATABASE_URL`; startup applies pending migrations and selects the PostgreSQL repository. Set `DATABASE_SSL=true` to enable verified TLS. This is mandatory in production when using PostgreSQL. See [the persistence guide](../../packages/persistence/README.md).

## Endpoints

- `GET /health`
- `POST /v1/sessions` — JSON: `{ "displayName": "Host" }`
- `POST /v1/sessions/:id/join` — JSON: `{ "displayName": "Guest", "inviteToken": "..." }`
- `GET /v1/sessions/:id` — requires `Authorization: Bearer <accessToken>`
- `PATCH /v1/sessions/:id/participants/:participantId` — owner token; JSON role `editor` or `viewer`
- `DELETE /v1/sessions/:id/participants/me` — leave session

## Explicit limitations

This is a development prototype, not a production service:
- The in-memory default loses state on restart; PostgreSQL is opt-in.
- There is no user account system, distributed rate limiting, or audit persistence.
- Invitations are bearer secrets; do not publish them.
- Bind is loopback-only. Do not expose this server to a network or deploy it publicly.
- No WebSocket, CRDT sync, terminal, filesystem, or remote execution endpoint exists.
