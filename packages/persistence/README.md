# @collaboration-platform/persistence

Persistence boundary for collaboration sessions.

## Adapters

- `InMemorySessionRepository`: deterministic development/test adapter.
- `PostgresSessionRepository`: adapter for an injected node-postgres compatible pool.

The package intentionally does not install or construct a PostgreSQL driver. The application owns connection configuration, TLS, pool sizing, secrets, and lifecycle.

## PostgreSQL setup

Apply `migrations/001_initial.sql` to a PostgreSQL database before using the adapter. Then inject a configured `pg.Pool`:

```js
import pg from "pg";
import { PostgresSessionRepository } from "@collaboration-platform/persistence";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const repository = new PostgresSessionRepository(pool);
```

The adapter stores only SHA-256 hashes of bearer and invitation tokens. Raw tokens are returned only at creation/join time and are never persisted.

## Transaction and concurrency model

Session creation, joining, role changes, and leaving use transactions. Operations that mutate a session lock its session row with `SELECT ... FOR UPDATE`, serializing concurrent membership and permission changes for that session.

## Operational requirements

- Use TLS for remote database connections.
- Keep `DATABASE_URL` in a secret manager/environment, never in source control.
- Use a least-privilege database role.
- Apply migrations through a controlled deployment process.
- Back up the database and test restoration.
- This adapter is not yet wired into the default local server bootstrap; the next integration step will select it from deployment configuration.
