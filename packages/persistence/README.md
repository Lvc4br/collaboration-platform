# @collaboration-platform/persistence

Repository adapters for collaboration sessions.

## Adapters

- `InMemorySessionRepository`: local development and unit tests.
- `PostgresSessionRepository`: accepts a `node-postgres` Pool instance.

## PostgreSQL bootstrap

The server selects PostgreSQL when `DATABASE_URL` is set. On startup it dynamically loads the `pg` driver, applies pending SQL migrations, then injects `PostgresSessionRepository` into the HTTP API. Without `DATABASE_URL`, it uses in-memory storage.

Environment:

- `DATABASE_URL`: PostgreSQL connection string.
- `DATABASE_SSL=true`: enable TLS with certificate verification. Required in production when `DATABASE_URL` is set.
- `DATABASE_POOL_MAX`: maximum pool size (default: 10).

Never commit connection strings or credentials. Use your deployment platform's secret manager. For managed databases, configure TLS and trust the provider's CA rather than disabling certificate verification.

## Migrations

`runMigrations(pool)` discovers numbered SQL files in `migrations/`, sorts them, and records their SHA-256 checksums in `schema_migrations`. A PostgreSQL advisory lock serializes concurrent startup migration attempts. Each migration and its ledger insert run in one transaction.

Applied migration files are immutable. If a stored checksum differs from the file, startup fails and requires a new forward migration; do not edit an already-applied migration.

The runner does not perform destructive schema resets or rollbacks. Back up production data before deploying schema changes.
