# Cross-window document recovery journal redesign

Status: partially implemented on the active branch. Immutable v2 operation records, ACK tombstones, cross-instance append tests, and v2-aware load/count/export paths have been added. Runtime tests, migration/compaction acceptance, Windows/POSIX verification, and full compatibility review remain outstanding. Do not yet claim the multi-window scenario production-ready.

## Problem and invariants

`DocumentRecoveryStore.save(sessionId, documentId, operations)` replaces one JSON file with a complete in-memory snapshot. `DocumentSyncManager` serializes those writes with an instance-local promise queue. Two independent extension hosts do not share that queue. If both load the same initial state and later save different pending arrays, the last atomic rename wins and can erase the other writer's unacknowledged operation.

A process-wide or filesystem mutex around the existing snapshot write is not sufficient: the second writer may acquire the lock later and still publish a stale snapshot. Blindly merging snapshots is also incorrect because an operation absent from a snapshot may have been acknowledged and removed, or may simply be unknown to a stale writer.

The replacement must preserve these invariants:

1. An operation is durable before it is sent to the server.
2. A server-acknowledged operation is removed from recovery without allowing another writer's stale state to resurrect it.
3. Concurrent writers cannot overwrite or delete one another's unacknowledged operations.
4. A crash during a write leaves either a complete immutable record or no record; it never leaves a partially committed operation.
5. Session/document identity, operation UUID, base64 integrity, and the existing per-document and archive size limits remain validated.
6. Corruption and ambiguous identity fail closed; recovery never silently discards edits.

## Proposed v2 storage: immutable operation records and ACK tombstones

Use one directory per hashed session/document identity. Store immutable records under generated UUID filenames:

- `operations/<operationId>.json`: identity, operationId, updateBase64, schema version, and creation timestamp.
- `acks/<operationId>.json`: identity, operationId, schema version, and acknowledgement timestamp.

Each record is staged in the same directory with exclusive creation, fully written and file-synced, then committed with an exclusive hard link (or a platform-tested equivalent that cannot replace an existing destination). Sync the containing directory where supported. Never mutate an existing operation or ACK record.

The pending set is the validated set of operation records for which no matching ACK record exists. An ACK is written only after the server has accepted that operation. A stale process cannot resurrect an acknowledged operation because the ACK tombstone is monotonic and is never removed during normal operation. Duplicate creation of the same operation ID must verify byte-for-byte equivalent identity and payload; a conflicting payload is corruption and must fail closed.

This is an append-only event model, not a merge of caller snapshots. Refactor the store API around explicit operations such as:

- `appendOperation(sessionId, documentId, operation)`
- `acknowledgeOperation(sessionId, documentId, operationId)`
- `loadPending(sessionId, documentId)`

The extension must await `appendOperation` before sending an update and await `acknowledgeOperation` after the send path confirms durable server acceptance. If ACK persistence fails, keep the operation pending locally and replay it with the same operation ID; server-side idempotency must make that replay safe.

## Recovery, export, and cleanup

- On load, enumerate only the exact operation/ACK filename patterns, validate every record, reject duplicate or mismatched identities, and compute pending operations by set difference.
- An operation record without an ACK is pending, including after abrupt process termination.
- An ACK without a corresponding v2 operation is not automatically an integrity error during the v1 compatibility period: the operation may exist only in the legacy snapshot, and the tombstone must still suppress it. Treat an orphan ACK as invalid only after a migration-complete marker and generation manifest establish that the legacy source is no longer authoritative; compaction must never infer this from absence alone.
- Export includes pending operations only, preserving operation IDs. Import writes immutable operation records and refuses conflicting IDs.
- Do not automatically delete ACK tombstones while multiple extension hosts may be active. Safe compaction requires a separate protocol (for example, a durable generation manifest plus proof that no older writer can reappear); age-based deletion alone is unsafe.
- Keep the existing 16 MiB per-document pending limit and 64/90 MiB export bounds, but calculate them over the reconstructed pending set before returning or writing it.
- Migration from v1 snapshot journals must be atomic and non-destructive: validate the complete v1 journal, write all v2 operation records, verify the reconstructed set, then write a migration-complete marker. Retain the v1 source until verification succeeds. Concurrent migration must be serialized or use an exclusive marker.

## Required regression and acceptance coverage

1. Two independent store instances append distinct operations concurrently; both survive reload.
2. Two independent writers append while a third acknowledges an earlier operation; the ACK remains authoritative and both later operations survive.
3. A stale writer cannot resurrect an ACKed operation.
4. Two writers attempt the same operation ID with identical payloads; the result is idempotent.
5. Two writers attempt the same operation ID with different payloads; the store fails closed.
6. Process termination during temp write leaves no visible partial record; termination after commit leaves a complete record.
7. ACK persistence failure retains the operation for replay with the same ID.
8. Repeated crash/restart and two-window tests on Windows and POSIX filesystems verify atomic no-overwrite semantics and directory durability behavior.
9. V1 migration, export/import, size limits, corrupted records, and cleanup are covered without deleting unacknowledged data.

## Rollout constraints

Do not claim multi-window same-session recovery support until the v2 protocol, migration, tests, and Windows/POSIX acceptance are complete. Keep the current pilot gate closed for this scenario. Do not solve this by merely adding a lock around `save()` or by merging full snapshots.


## Implementation progress (2026-12-17)

Implemented in the current branch:
- Immutable v2 operation records are committed with exclusive hard links; concurrent writes of different operation IDs coexist.
- Reusing an operation ID with identical content is idempotent; a different payload for the same ID fails closed.
- ACK tombstones are immutable and filter both v2 records and stale v1 snapshot entries, preventing a legacy snapshot from resurrecting an acknowledged operation.
- The VS Code sync queue now appends pending operations before send and persists the ACK tombstone before removing an acknowledged operation from memory.
- Load, pending counts, and export now include the reconstructed v2 pending set; imports refuse to overwrite an existing v2 journal.
- Added deterministic tests for independent store instances, ACK tombstones, operation-ID conflicts, and v2 count/export behavior.

Known gaps:
- No test suite or Windows/POSIX runtime acceptance has been executed in this environment.
- The v1 snapshot remains present as a compatibility source; an explicit migration-complete marker and safe compaction protocol are not implemented.
- Cross-process aggregate 16 MiB capacity reservation for v2 append/ACK is serialized under the per-document writer lock and re-read before each append. Legacy v1 snapshot writers do not participate in that lock, so mixed-version writers are not supported. If the pending set reaches capacity, append fails closed and preserves existing records; no compaction or automatic reclamation is implemented.
- Export/import compatibility with mixed legacy/v2 journals needs end-to-end verification.
- V2 ACK tombstones are intentionally retained; compaction is not implemented.
- Multi-window behavior remains a release blocker until these gaps and the acceptance matrix above are closed.

## Abandoned writer-lock recovery procedure (operator-only)

A `.writer-lock` directory is intentionally never stolen automatically. Its `owner.json` PID and timestamp are diagnostic hints, not proof that the owner is dead: PIDs can be reused, the file can be missing after a crash, and a shared/network filesystem may be accessed from another host.

If an append/ACK repeatedly times out:

1. Stop editing and close **every** VS Code window/extension host that uses this same global-storage directory. If the storage directory is shared across OS accounts, machines, containers, or network mounts, stop all of those writers too. The current protocol is not accepted for shared/network filesystems.
2. Preserve a backup copy of the entire affected `<hash>.v2` directory, including `operations`, `acks`, `identity.json`, and `.writer-lock`. Do not edit or delete operation or ACK records.
3. Inspect `.writer-lock/owner.json` if present. Use the PID only to help identify the former process; do not use PID absence, PID age, or lock-directory age as the sole basis for declaring it abandoned.
4. Verify independently that no process or host capable of writing to this storage location remains active. If that cannot be established, do not remove the lock; escalate for manual recovery.
5. Only after all writers are stopped and the backup is secured, remove **only** the `.writer-lock` directory. Leave the journal contents untouched.
6. Reopen one VS Code window and verify the document's pending recovery queue before allowing normal collaboration to resume. Retain the backup until the recovered edits are confirmed.

A missing or malformed owner file does not make lock removal safe by itself. Never automate this procedure based only on elapsed time or PID checks.
- Lock acquisition now handles `EEXIST` only around the atomic lock-directory `mkdir`; an `EEXIST` raised by owner metadata creation or the protected callback propagates as the original operation error rather than being retried as contention. A regression asserts one callback invocation, original error identity, and lock cleanup. This test is authored but has not been executed.

- The sync manager no longer replaces an in-memory pending queue with a consolidated Yjs snapshot when the byte limit is exceeded: doing so could discard IDs while immutable v2 records remained on disk. It retains the original pending operation IDs and pauses automatic sending when the in-memory pending set exceeds the cap; failed appends leave the already durable prefix intact and surface a persistence error.
- A state-vector diff larger than 16 MiB is no longer queued as a single unpersistable operation or marked synchronized. The editor/Yjs state is retained in memory, the document remains unsynchronized, and the user is warned to keep the editor open and recover/export edits before proceeding. A focused regression is authored; not executed.
- These safeguards prevent the prior snapshot-replacement data-loss path, but they do not solve the capacity exhaustion UX or provide compaction. The next design step must define a durable generation/snapshot manifest and a safe quiescence or fencing protocol before deleting old operations or ACK tombstones.


## Compaction protocol decision (2026-12-17)

**Decision: do not implement online deletion/compaction in the current v2 format.** The existing UUID-only operation records and independent ACK tombstones do not contain enough information to prove that a removed tombstone can never be needed again. Deleting an ACK because its operation appears in a snapshot is not sufficient: a process that loaded an older pending set may append that operation again after compaction. A filesystem lock serializes current v2 writers, but it does not fence an already-running older extension host that does not understand a generation manifest.

### Required format capabilities before compaction

A future format must introduce all of the following before it may reclaim v2 records:

1. **Monotonic document epoch and operation sequence.** Under the per-document lock, each append obtains a strictly increasing sequence in the active epoch. UUID remains the idempotency key; sequence is the ordering/fencing coordinate.
2. **Authoritative generation manifest.** The manifest identifies session/document, format version, epoch, generation ID, parent generation, snapshot filename and SHA-256, byte length, highest included sequence, and an exact ACK checkpoint. Readers validate the manifest and snapshot hash before treating the generation as authoritative.
3. **Writer fencing on every mutation.** Every append and ACK reads the active manifest while holding the lock and must write only to that epoch/generation. A stale generation token is rejected; it must never silently recreate a retired generation directory. The active generation must be re-read after acquiring the lock, not cached from process startup.
4. **Exact ACK checkpoint semantics.** A checkpoint may advance only over a contiguous prefix of operation sequences for which every operation is durably acknowledged. Out-of-order ACKs remain explicit records above the checkpoint. UUID-only ACK tombstones cannot be discarded merely because their operations are absent from a pending snapshot.
5. **Compatibility barrier.** Compaction is forbidden while any writer that does not enforce epoch fencing may still access the storage directory. The current v2 writer does not read or enforce a generation manifest, so a manifest added alongside v2 is not a fence. Until a minimum extension version / all-host restart barrier is established and verified, retain the complete v2 journal and tombstones.
6. **Crash-safe publication.** Build the next generation in a new immutable directory; write and fsync snapshot, hash, and manifest; fsync the generation directory; publish the active-generation pointer with an exclusive/atomic replacement primitive whose behavior is tested on each supported filesystem; fsync the parent directory. Do not mutate or delete the prior generation during publication.
7. **Delayed reclamation.** Retain the parent generation until a later successful open validates the active generation and proves no process can still hold a writer lease for the parent. Only then may cleanup remove the parent. If that proof is unavailable, retain it indefinitely.
8. **Fail-closed recovery.** If the active pointer, manifest, snapshot hash, parent chain, or ACK checkpoint is inconsistent, preserve all generations and block writes. Recovery must not guess the newest directory by timestamp or generation name.

### Crash and concurrency acceptance matrix

| Interruption / race | Required recovery result |
| --- | --- |
| Crash while writing snapshot temp | Previous active generation remains authoritative; temp is preserved/cleaned only under the established stale-temp policy. |
| Crash after snapshot fsync but before manifest publication | Previous generation remains active; unreferenced candidate is not promoted by timestamp. |
| Crash after manifest file fsync but before active-pointer publication | Previous generation remains active; candidate is inert. |
| Crash during active-pointer replacement | On restart, exactly one valid pointer is readable; otherwise fail closed and preserve both generations. |
| Crash after pointer publication but before parent-directory fsync | Platform-specific durability test must establish whether old or new pointer survives; either valid generation is acceptable, ambiguity is not. |
| Crash after new generation activation but before old-generation cleanup | New generation is active; old generation remains available and cleanup is idempotent. |
| Writer waits across generation switch | It re-reads the active epoch under lock and either appends to the new generation or rejects its stale token; it cannot write into the retired generation. |
| ACK races with snapshot creation | Both serialize under the same lock; snapshot and ACK checkpoint reflect one consistent prefix. |
| Older v2 host races with compaction | Compaction must be blocked by the compatibility barrier; current v2 cannot be safely fenced by a manifest it ignores. |
| Corrupt active snapshot or ACK checkpoint | Fail closed; retain all source records and require explicit recovery. |

### Implementation sequence after the compatibility barrier exists

- Add the new generation schema and strict validators without changing v2 reads.
- Add a read-only verifier that reconstructs the candidate state and compares exact operation IDs and payload hashes against the v2 pending set.
- Add sequence assignment and contiguous ACK checkpointing under the same per-document lock.
- Add a dual-read / new-write transition with no deletion; verify identical pending sets across both formats.
- Add crash-injection tests at every publication boundary and multi-process tests on Windows and POSIX.
- Enable generation publication behind an explicit feature gate, still retaining v2.
- Only after a verified all-writer compatibility barrier, activate generation writes and test stale-token rejection.
- Reclaim old operation and ACK files in a separate later release, never in the same transaction that first publishes the new generation.

Until these prerequisites are implemented and tested, capacity exhaustion remains a deliberate fail-closed condition. The 16 MiB limit must not be bypassed by dropping tombstones or replacing the journal with an unverified snapshot.


## Legacy ACK compatibility clarification (2026-12-17)

A durable ACK tombstone can legitimately have no matching immutable v2 operation record while a v1 snapshot is still part of the recovery set. This occurs when the operation was originally persisted only in v1 and then acknowledged through the v2 ACK path. The tombstone must filter that operation from the v1 snapshot; rejecting the pair as corruption would block recovery of unrelated pending edits.

The regression test `ACK tombstones may refer to operations retained only in a legacy snapshot` fixes this compatibility contract. Once a future migration protocol proves that v1 is retired for a document, the generation metadata may impose stricter orphan-record validation. Until then, absence from the v2 operations directory is not proof of corruption and is never permission to discard the ACK.

- Recovery archive import now shares the per-document writer lock with v2 append/ACK mutations. Import checks both v1 and v2 existence only while holding that lock, and append/ACK create the v2 identity record only after acquiring it. This closes the check-then-write race where an import could otherwise publish a legacy snapshot after a concurrent writer had begun creating a v2 journal. A deterministic lock-order regression was added; it is authored but has not been executed.

- V2 temporary-record cleanup is now writer-only: append/ACK paths clean expired operation/ACK temp files while holding the per-document writer lock. Read-only load no longer deletes v2 temp files, avoiding a reader removing a slow live writer's temporary record. A regression verifies that load preserves an old temp and the next locked writer cleans it; authored, not executed.


## Export/count snapshot consistency review (2026-12-17)

A source review of `countOperations` and `exportAll` found that both enumerate journal identities and then call the unlocked `load` path for v2 journals. Each operation and ACK record is immutable, but the operation-directory and ACK-directory listings are not captured under one shared document lock. If an ACK is committed between those reads, a count or export can include an operation that has already been acknowledged. This is a stale-positive snapshot rather than evidence that a pending operation was deleted, but it can produce an unnecessarily replayable recovery archive and an inaccurate pending count.

The aggregate count across multiple documents is also not a transactionally consistent session-wide snapshot: documents are read at different instants. Until a safe read-snapshot protocol is implemented, treat the count as advisory and do not present it as a linearizable session total. Export must not be advertised as a point-in-time snapshot across concurrent writers. The next implementation must provide a per-document read barrier shared with append/ACK without allowing a reader to create or bless a partially initialized v2 directory, and must avoid nested acquisition when append/ACK already hold the writer lock. A session-wide atomic export would additionally require deterministic multi-document lock ordering or an explicit documented per-document snapshot contract.

No code change or runtime test is claimed by this review. The issue is recorded as an outstanding consistency limitation rather than introducing a read lock that could deadlock existing mutation paths or turn an incomplete v2 directory into an apparently valid journal.

## Per-document read barrier update (2026-12-17)

The extension now exposes an internal loadConsistent(sessionId, documentId) read path that acquires the same per-document writer lock used by append and ACK, validates or initializes only an otherwise empty v2 directory, and reconstructs the merged v1+v2 pending set while mutations are excluded. countOperations() and exportAll() now use this path for each discovered document, so an ACK racing a particular document's count/export cannot produce a stale-positive pending operation for that document.

The barrier deliberately does not claim a globally atomic snapshot across all documents: the top-level document inventory is enumerated before each document lock is acquired, so documents created concurrently after enumeration may be absent from that export/count. Counts remain advisory; exports are per-document consistent, not whole-archive point-in-time transactions. A partially initialized v2 directory with artifacts but no identity record fails closed instead of being blessed as empty.

Focused tests were added to verify that count/export wait behind an existing document writer lock and that durable ACKs are excluded from subsequent count/export results. These tests are authored but NOT EXECUTED. Windows/POSIX independent-process acceptance, v1 migration/compaction, and crash-injection coverage remain release blockers.
## Legacy import identity initialization (2026-12-17)

Static review of the new read barrier exposed an interaction in the existing import path: acquiring the per-document lock creates the v2 directory, while a successful legacy-format import previously left that directory without its identity record. The v2 reader correctly fails closed on such a directory, which could make the just-imported legacy snapshot unreadable. The import path now writes the immutable v2 identity under the lock before publishing the legacy snapshot; if publication fails before the snapshot exists, it removes the empty identity marker so a retry remains possible. A missing identity with a completely empty directory is treated as no v2 data, while a live lock or any journal artifacts without identity still fail closed.

The existing import round-trip regression exercises the corrected path, but it has not been executed. This is a source-level correction only until the extension test suite runs.