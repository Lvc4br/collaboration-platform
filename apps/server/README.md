# @collaboration-platform/server

Local HTTP API for session lifecycle experiments.

## Run

From the repository root:

```bash
npm install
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

## Persistence configuration

Without `DATABASE_URL`, the server uses in-memory storage. With `DATABASE_URL`, it loads the PostgreSQL driver and checks for the initial schema before accepting traffic.

For a controlled local environment, set `MIGRATE_ON_START=true` to apply pending SQL migrations at startup. In deployment, run migrations as a separate controlled step and leave this flag disabled. Set `PGSSL=true` when the database requires TLS with certificate verification.

Example PowerShell:

```powershell
$env:DATABASE_URL = "postgresql://user:password@localhost:5432/collaboration"
$env:MIGRATE_ON_START = "true"
npm run start --workspace @collaboration-platform/server
```

Do not commit credentials or expose this local prototype publicly.

## Explicit limitations

This remains a development prototype, not a production service:
- PostgreSQL persistence is available, but there is no user account system, distributed rate limiting, or audit persistence.
- Invitations and access tokens are bearer secrets; do not publish them.
- The server binds to loopback only. Do not expose it to a network or deploy it publicly.
- No WebSocket, CRDT sync, terminal, filesystem, or remote execution endpoint exists.
