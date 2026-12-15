# @collaboration-platform/persistence

Persistence boundary for collaboration sessions.

## Adapters

- `InMemorySessionRepository`: deterministic development/test adapter.
- `PostgresSessionRepository`: transactional adapter for a node-postgres pool.
- `runMigrations`: ordered, advisory-lock-protected SQL migration runner.
- `createSessionRepositoryFromEnvironment`: selects memory or PostgreSQL based on environment.

## PostgreSQL setup

Install the optional server driver from the repository root:

```bash
npm install --workspace @collaboration-platform/server pg
```

Set `DATABASE_URL` to a PostgreSQL connection string. The server checks the database schema at startup. For a controlled local setup, `MIGRATE_ON_START=true` applies pending migrations automatically; for deployments, prefer a separate migration step and leave it disabled.

`PGSSL=true` enables TLS with certificate verification. Never disable certificate verification for a remote production database.

The adapter stores only SHA-256 hashes of bearer and invitation tokens. Raw tokens are returned only at creation/join time and are never persisted.

## Migration behavior

Migration files use the format `NNN_description.sql`. The runner records successful migrations in `collaboration_schema_migrations`, applies each migration transactionally, and uses a PostgreSQL advisory lock to prevent two instances from migrating simultaneously.

## Operational requirements

- Keep `DATABASE_URL` in a secret manager/environment, never in source control.
- Use TLS for remote database connections and a least-privilege database role.
- Run migrations as a controlled deployment operation.
- Back up the database and test restoration.
- The local server still binds to loopback by default and is not production-ready.
