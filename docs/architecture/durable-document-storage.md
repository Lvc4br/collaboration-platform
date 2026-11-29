# Durable document update journal

## Purpose

The persistence package provides a durable append-only journal for Yjs document updates. It is deliberately separate from the WebSocket gateway so storage behavior can be validated before enabling it in the realtime request path.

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

## Safety limits

- 64 KiB maximum per update.
- 10,000 updates per document.
- 16 MiB total journal bytes per document.
- Safe document/update identifiers only.
- Session-scoped composite keys and foreign keys.

When a limit is reached, writes fail with an explicit compaction-required error. No automatic deletion or truncation is performed.

## Deliberate limitations

This is the persistence foundation, not yet end-to-end durable collaboration:

- The WebSocket gateway does not yet load/replay or append to this repository.
- There is no snapshot/compaction mechanism yet.
- Replay currently reads the complete update journal.
- Multi-instance fan-out and permission-revocation propagation remain separate milestones.
- PostgreSQL integration tests against a real database are still required; the current tests exercise repository behavior with an in-memory adapter and a deterministic Pool stub.

The next integration step must persist an accepted update before broadcasting it to peers, replay stored updates before serving the initial sync response, and define how documents are created and cleaned up without tying durable lifetime to the last connected subscriber.
