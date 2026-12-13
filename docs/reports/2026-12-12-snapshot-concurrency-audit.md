# Concurrent snapshot revision audit

**Date:** 2026-12-12  
**Branch:** `prep/marketplace-package-fixes`  
**Audited implementation baseline:** `cd9056f3cbd7b5a6bbf373b58e2b1d1654506c52`  
**Execution status:** source and regression tests committed; tests not executed. GitHub Actions remains frozen pending resource renewal, and no local checkout was available for an independent run.

## Finding: snapshot commits did not advance the document sequence

`storeSnapshot()` used a row lock and compared `expectedSequence` with the latest durable sequence, but it stored the snapshot at the same sequence. Two different gateways could therefore submit different full snapshots based on the same revision: the first transaction committed, but the second transaction still observed the unchanged sequence and could overwrite the first snapshot. The row lock serialized the writes but did not make the second writer stale.

## Correction

- Every newly accepted full-snapshot transfer now allocates a revision from the same PostgreSQL `BIGSERIAL` sequence generator used by incremental journal updates. This avoids the generator falling behind after repeated snapshot-only commits.
- PostgreSQL stores that allocated sequence in `collaboration_documents.snapshot_sequence`, the transfer idempotency receipt, the transactional outbox payload, and `pg_notify` event.
- The in-memory repository mirrors the same monotonic sequence behavior.
- A second snapshot based on the old sequence is rejected as stale after the first commits.
- The realtime gateway updates `entry.lastSequence` from the committed/duplicate receipt and merges the verified transfer into its local Yjs replica before accepting later writes.
- Idempotent retries retain the original receipt sequence and do not create another revision.
- The revision allocator is global to the update table, not per document. Sequence gaps are expected; clients must treat revisions as monotonic server-issued cursors and must not assume consecutive integers.

## Regression coverage authored

- In-memory test verifies snapshot commit advances sequence, retry returns the original receipt, old concurrent snapshot is rejected, and a subsequent append uses the next sequence.
- PostgreSQL repository test simulates row-lock serialization and verifies a competing stale snapshot cannot overwrite the first committed revision.
- PostgreSQL integration test now verifies that a subsequent incremental update receives a sequence greater than the committed snapshot revision.
- Repository regression test simulates a globally advanced BIGSERIAL allocator and verifies a new document accepts a non-contiguous first snapshot revision and publishes that exact revision in `pg_notify`.
- Existing outbox test now expects the snapshot event and notification to carry the incremented document sequence.

## Files changed

- `packages/persistence/src/document-repository.js`
- `packages/persistence/test/document-repository.test.mjs`
- `apps/server/src/realtime.js`
- `docs/architecture/realtime-chunked-document-transfer.md`

## Validation still required

- Run persistence repository tests and the PostgreSQL integration suite against a real database.
- Run realtime tests for two gateways racing a large transfer against an incremental update and against another large transfer.
- Confirm client reconnect/replay semantics when a snapshot commit increments the sequence without a normal `document.update` envelope.
- Add/retain regression coverage where another document has advanced the shared BIGSERIAL allocator, proving a new document can safely receive a non-contiguous first snapshot revision.
- Run the complete CI matrix and VSIX packaging after GitHub Actions resources are confirmed available.

**No workflow, build, deployment, PR, merge, tag, or release was initiated.** Changes remain on the preparation branch and are not included in PR #111.
