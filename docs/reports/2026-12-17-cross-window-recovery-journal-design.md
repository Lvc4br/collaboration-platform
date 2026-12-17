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
- An ACK without a corresponding operation is an integrity error unless a separately specified compaction manifest proves that the operation was compacted.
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
