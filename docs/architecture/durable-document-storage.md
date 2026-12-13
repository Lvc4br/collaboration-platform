# Durable document update journal

## Purpose

The persistence package stores immutable binary Yjs updates in a session-scoped journal. The realtime gateway can be given any implementation of the document repository contract, keeping transport behavior independent from the database driver.

## PostgreSQL schema

Migrations `002_document_journal.sql` and `003_document_snapshots.sql` add:

- `collaboration_documents`: document identity scoped by session.
- `collaboration_document_updates`: immutable binary Yjs updates, idempotent by `update_id`.
- A monotonic per-document journal sequence.
- A binary Yjs snapshot and the sequence represented by that snapshot.
- Compact idempotency receipts containing payload hashes, retained after journal compaction.
- An index supporting ordered journal replay by sequence.
- Foreign keys that cascade document data when its session is deleted.

## Repository contract

`PostgresDocumentRepository` and `InMemoryDocumentRepository` expose:

- `ensureDocument({ sessionId, documentId })`
- `getDocumentSnapshot({ sessionId, documentId })`
- `appendUpdate({ sessionId, documentId, updateId, update, expectedSequence })`
- `getUpdates({ sessionId, documentId })`
- `compactDocument({ sessionId, documentId, snapshot, throughSequence })`
- `deleteDocument({ sessionId, documentId })`

Appending locks the document row, verifies the caller's expected sequence, checks the durable idempotency receipt and enforces journal limits in a transaction. A stale replica is rejected instead of being allowed to overwrite state it has not observed. Compaction locks the same row, verifies that the supplied boundary is a committed update sequence, stores the snapshot and deletes only journal rows at or below that sequence in one transaction; newer updates remain in the journal. SHA-256 payload receipts survive compaction, so retries retain their idempotency guarantee without retaining the full update bytes. Existing journal entries are backfilled with legacy MD5 receipts during migration. A repeated update ID is accepted only when its payload hash matches; conflicting reuse fails closed. The update payload is binary and limited to 64 KiB.

## Realtime integration

`attachRealtime(server, { repository, documentRepository })` accepts the session repository and a document repository separately.

The gateway now:

1. Initializes a document record, restores its snapshot, then replays only the updates remaining in the journal before returning the initial synchronization response.
2. Coalesces concurrent first-open requests for the same session/document into one load operation.
3. Serializes writes per in-memory document replica and supplies an optimistic sequence to reject stale writers.
4. Validates an incoming update against a temporary Yjs replica before persistence.
5. Derives a stable storage idempotency key from the authenticated participant ID and envelope `messageId`.
6. Persists the update before applying it to the live replica and broadcasting it.
7. Fails closed: storage errors produce `protocol.error`, leave the live replica unchanged, and do not broadcast the update.
8. Sends document updates and awareness only to sockets subscribed to that specific document.
9. Compacts automatically after 500 updates or 1 MiB of journal payload, whichever comes first.
10. Keeps a document replica available after its last subscriber disconnects; the replica is destroyed only when the gateway shuts down.

A document is therefore recoverable after a gateway restart as long as the injected repository itself survives that restart. The repository is the source of truth; the in-memory Yjs instance is only a cache.

### Runtime bootstrap and PostgreSQL deployment

The server composition root now supports two explicit modes:

- Local development: `COLLABORATION_STORAGE=memory` (default outside production).
- Durable deployment: `COLLABORATION_STORAGE=postgres` with `DATABASE_URL`.

Production automatically selects PostgreSQL and refuses to start with in-memory persistence. The server creates one node-postgres pool and injects it into the session, document, and presence repositories. Two dedicated LISTEN clients are held for document and presence events, so DATABASE_POOL_MAX must be at least 3. Startup checks connectivity and runs pending SQL migrations before opening the HTTP listener. A configured PostgreSQL startup fails closed if the URL, database, or migrations are unavailable.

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

- 64 KiB maximum per update and 16 MiB maximum stored snapshot.
- 10,000 updates per document.
- 16 MiB total journal bytes per document.
- 64 loaded documents per session in one gateway process.
- Safe document/update identifiers only.
- Session-scoped composite keys and foreign keys.

The gateway automatically creates snapshots after 500 journal entries or 1 MiB of appended update payload. Snapshot replacement and deletion of represented journal rows are atomic. The sequence guard rejects stale replicas and prevents a compaction from deleting updates that were committed after the snapshot's known state. If a journal limit is reached before compaction can complete, writes fail closed; no automatic truncation is performed. Loaded document replicas currently remain cached until gateway shutdown; the per-session loaded-document limit bounds this cache, but a future lifecycle/eviction policy is still required.

## Remaining limitations

- Snapshot compaction bounds journal replay and retained update rows; snapshot and sync responses are still subject to transport-size limits.
- CI now provisions PostgreSQL 16 and exercises migrations, journal replay, idempotency conflicts, and session-delete cascades when the integration database URL is present.
- PostgreSQL snapshot/compaction tests are wired into the PostgreSQL 16 CI service. Historical green checks apply only to their recorded commit SHAs; the current preparation head must be revalidated after the explicit CI/CD resource freeze is lifted.
- PostgreSQL-backed multi-instance document fan-out uses a dedicated `LISTEN collaboration_document_events` connection per gateway. Successful journal appends and snapshot transfers publish a compact `NOTIFY` event in the same transaction as the durable write. Other gateways reload the committed snapshot/journal, merge the Yjs state into their local replica, and broadcast only the resulting state-vector diff to subscribers. The notification contains identifiers and sequence metadata only; document bytes remain in PostgreSQL, avoiding PostgreSQL's small NOTIFY payload limit.
- Event subscription is established before the HTTP listener accepts traffic. Listener connection failures therefore fail startup closed in PostgreSQL mode. If a gateway cannot reload or apply a committed event, it closes subscribers with 1011 so clients reconnect and recover from durable storage.
- The originating gateway advances its local sequence before its own post-commit notification is handled; duplicate notifications are harmless. Optimistic sequence checks still reject stale concurrent writes with `DOCUMENT_STALE`, and the VS Code adapter preserves the editor buffer while instructing the user to synchronize and review/retry local edits.
- This fan-out covers durable document updates and transferred snapshots. Participant join/leave and active connection counts are distributed through PostgreSQL presence leases. Ephemeral presence.update payloads and Yjs awareness remain gateway-local, and global connection admission limits are still enforced per gateway.
- Owner-authorized permission changes are propagated across gateways through the presence notification channel. Each gateway re-reads authoritative participant state and connected clients update local UI/read-write mode; the server still revalidates authorization on every realtime operation.
- Filesystem writes, workspace path authorization, and editor-specific file lifecycle remain outside this milestone.


## LISTEN connection recovery

The PostgreSQL document-event subscription owns a dedicated pool client and now
reconnects automatically after an `error` or `end` event. Reconnection uses
bounded exponential backoff (1 second by default, capped at 30 seconds). The
subscription exposes lifecycle callbacks so the realtime gateway can stop
serving data while the event stream is unavailable.

When the listener disconnects, the gateway fails closed: it rejects new
WebSocket upgrades with HTTP 503, terminates existing realtime sockets, and
discards cached Yjs replicas. Once `LISTEN` is re-established, the gateway
accepts new connections; each document is restored from its consistent
PostgreSQL snapshot-plus-journal read. This deliberately favors a reconnect
over serving a potentially stale replica during an event gap.

Gateway shutdown awaits `UNLISTEN` and releases the dedicated listener client
before the PostgreSQL pool is closed. Reconnect timers are cancelled during
shutdown, and lifecycle callbacks cannot restart a closed subscription.
