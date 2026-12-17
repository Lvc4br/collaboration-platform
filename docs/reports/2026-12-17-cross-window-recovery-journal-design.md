# Cross-window document recovery journal redesign

Status: design proposal; not implemented. The current snapshot journal remains supported only for a single extension-host writer per session/document.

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
