# Idempotency receipt retention audit

**Date:** 2026-12-12  
**Branch:** `prep/marketplace-package-fixes`  
**Audited baseline:** `428083ea6ac34c7d2974e37bc066eae4854e3c55`  
**Execution status:** static source and migration audit; no tests or GitHub Actions executed.

## Scope

Reviewed:

- `packages/persistence/src/document-repository.js`
- `packages/persistence/migrations/001_initial.sql`
- `packages/persistence/migrations/002_document_journal.sql`
- `packages/persistence/migrations/003_document_snapshots.sql`
- `packages/persistence/test/document-repository.test.mjs`
- Client recovery contract documented in `docs/reports/2026-12-12-client-recovery-audit.md`

## Findings

### 1. Receipt retention is currently indefinite for the lifetime of a document

Migration 003 creates `collaboration_document_update_receipts` with a primary key over:

`(session_id, document_id, update_id)`

The receipt has a payload hash, hash algorithm, committed sequence and creation timestamp. Its foreign key references `collaboration_documents` with `ON DELETE CASCADE`.

There is no TTL, scheduled cleanup, age-based pruning, or receipt deletion in the reviewed repository implementation. Document compaction deletes rows from `collaboration_document_updates`, but deliberately leaves receipts behind. Deleting a document or its parent session removes the receipts through the foreign-key cascade.

### 2. Replay behavior is safe across compaction

Both `appendUpdate()` and `storeSnapshot()` look up the receipt using the session/document/operation key before accepting a new write. A matching payload returns the original committed sequence as a duplicate. A different payload for an existing key is rejected.

This means a client can retry an operation after a lost ACK even if the original binary journal row has already been compacted into a snapshot. The receipt is the durable idempotency memory that makes this possible.

### 3. Idempotency scope is isolated by session and document

The database primary key and lookup predicate include all three values: session ID, document ID and operation ID. Reuse of an operation ID in another session or document is therefore a separate key. The operation ID alone is not globally unique.

Incremental updates and transferred snapshots share this receipt namespace. A transfer ID colliding with an update ID in the same document is treated as the same logical key: identical payload is a duplicate; different payload is rejected. Clients should therefore generate unique, stable operation IDs and avoid reusing IDs across operation kinds within a document.

### 4. Hash compatibility

New receipts use SHA-256. Migration 003 backfills existing journal rows using MD5 and records the algorithm per receipt; duplicate validation selects the stored algorithm. This preserves compatibility for pre-existing rows while new operations use SHA-256.

### 5. Existing test coverage

The persistence unit suite already contains cases for duplicate updates, same ID with different payload, replay after compaction, and snapshot transfer replay / payload mismatch. These tests are authored in the repository but were not executed during this audit.

## Decision: do not add time-based receipt pruning

An arbitrary retention window cannot currently be justified: the client recovery journal preserves pending operations across Extension Host restarts, and the supported maximum offline/retry interval has not been specified. A receipt that expires before a client retries could permit an already-committed update to be appended again.

Therefore:

- Keep receipts for the full lifetime of the document.
- Do not add age-based deletion or a scheduled receipt cleanup job.
- Treat document/session deletion as the current receipt lifecycle boundary.
- Track receipt-table growth as an operational storage concern.
- Before introducing bounded retention, define and enforce a maximum offline recovery window, including client-side expiry behavior and a safe server response when an old operation can no longer be proven idempotent.

## Follow-up work

1. Define the product's supported offline recovery window and whether users can explicitly discard a pending local journal.
2. Add operational visibility for receipt row count and storage size per deployment, without exposing document contents.
3. Consider a deliberate document lifecycle/archive policy before attempting to bound receipt storage.
4. Run the persistence and real PostgreSQL integration suites after CI resources return.
5. Add an end-to-end WebSocket test for a committed operation whose ACK is lost, followed by retry after compaction.

No workflow, remote build, deployment, merge, or release was started during this audit.


### PostgreSQL integration coverage

A follow-up inspection of `apps/server/test/postgres.integration.test.mjs` confirmed that the real PostgreSQL integration scenario also covers:

- first append and duplicate append returning the original sequence;
- same operation ID with a different payload being rejected;
- receipt replay after `compactDocument()` has removed the binary journal row;
- snapshot-transfer duplicate replay and payload mismatch rejection;
- subsequent incremental updates receiving a sequence greater than the committed snapshot revision.

This is stronger than the in-memory-only coverage noted above. The integration test requires a PostgreSQL environment and was not executed during this audit. Explicit cross-session and cross-document reuse of the same operation ID is not demonstrated in the inspected integration segment; the schema key and repository predicates provide the isolation structurally.
