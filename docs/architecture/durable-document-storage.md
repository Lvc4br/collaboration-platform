# Durable document update journal

## Purpose

The persistence package stores immutable binary Yjs updates in a session-scoped journal. The realtime gateway can be given any implementation of the document repository contract, keeping transport behavior independent from the database driver.

## PostgreSQL schema

Migration `002_document_journal.sql` adds:

- `collaboration_documents`: document identity scoped by session.
- `collaboration_document_updates`: immutable binary Yjs updates, idempotent by `update_id`.
- A replay index ordered by creation timestamp and update ID.
- Foreign keys that cascade document data when its session is deleted.

## Repository contract

`PostgresDocumentRepository` and `InMemoryDocumentRepository` expose:

- `ensureDocument({ sessionId, documentId })`
- `appendUpdate({ sessionId, documentId, updateId, update })`
- `getUpdates({ sessionId, documentId })`
- `deleteDocument({ sessionId, documentId })`

Appending locks the document row, checks the idempotency key and enforces journal limits in a transaction. A repeated update ID is accepted only when its binary payload is byte-for-byte identical; conflicting reuse fails closed. The update payload is binary and limited to 64 KiB.

## Realtime integration

`attachRealtime(server, { repository, documentRepository })` accepts the session repository and a document repository separately.

The gateway now:

1. Initializes a document record and replays its stored Yjs updates before returning the initial synchronization response.
2. Coalesces concurrent first-open requests for the same session/document into one load operation.
3. Serializes writes per in-memory document replica.
4. Validates an incoming update against a temporary Yjs replica before persistence.
5. Derives a stable storage idempotency key from the authenticated participant ID and envelope `messageId`.
6. Persists the update before applying it to the live replica and broadcasting it.
7. Fails closed: storage errors produce `protocol.error`, leave the live replica unchanged, and do not broadcast the update.
8. Sends document updates and awareness only to sockets subscribed to that specific document.
9. Keeps a document replica available after its last subscriber disconnects; the replica is destroyed only when the gateway shuts down.

A document is therefore recoverable after a gateway restart as long as the injected repository itself survives that restart. The repository is the source of truth; the in-memory Yjs instance is only a cache.

### Runtime bootstrap and PostgreSQL deployment

The server composition root now supports two explicit modes:

- Local development: `COLLABORATION_STORAGE=memory` (default outside production).
- Durable deployment: `COLLABORATION_STORAGE=postgres` with `DATABASE_URL`.

Production automatically selects PostgreSQL and refuses to start with in-memory persistence. The server creates one node-postgres pool and injects that same pool into both `PostgresSessionRepository` and `PostgresDocumentRepository`; this is required because document rows reference sessions in the same database. Startup checks connectivity and runs pending SQL migrations before opening the HTTP listener. A configured PostgreSQL startup fails closed if the URL, database, or migrations are unavailable.

Example environment:

```env
NODE_ENV=production
COLLABORATION_STORAGE=postgres
DATABASE_URL=postgresql://<user>:<password>@<host>:5432/<database>?sslmode=require
DATABASE_POOL_MAX=10
HOST=0.0.0.0
PORT=4317
```

Do not commit real credentials. Supply `DATABASE_URL` through the deployment platform's secret/environment configuration. The migration runner applies lexically ordered files matching `NNN_name.sql`, records SHA-256 checksums in `collaboration_schema_migrations`, serializes concurrent migration attempts with a PostgreSQL advisory transaction lock, and rejects edits to migrations already applied. Schema changes must be added as new numbered migration files.

Local in-memory mode remains intentionally non-durable and is suitable only for development/tests.

## Safety limits

- 64 KiB maximum per update.
- 10,000 updates per document.
- 16 MiB total journal bytes per document.
- 64 loaded documents per session in one gateway process.
- Safe document/update identifiers only.
- Session-scoped composite keys and foreign keys.

When a journal limit is reached, writes fail with an explicit compaction-required error. No automatic deletion or truncation is performed. Loaded document replicas currently remain cached until gateway shutdown; the per-session loaded-document limit bounds this cache, but a future lifecycle/eviction policy is still required.

## Remaining limitations

- No snapshot/compaction mechanism yet; documents eventually hit journal quotas or sync payload limits.
- Replay currently reads the complete update journal.
- CI now provisions PostgreSQL 16 and exercises migrations, journal replay, idempotency conflicts, and session-delete cascades when the integration database URL is present.
- PostgreSQL integration tests against a real database are still required; current persistence tests use an in-memory adapter and deterministic Pool stubs.
- Multi-instance fan-out and cross-instance document coordination are not implemented.
- Active permission changes are not yet propagated to already-connected sockets.
- Filesystem writes, workspace path authorization, and editor-specific file lifecycle remain outside this milestone.
