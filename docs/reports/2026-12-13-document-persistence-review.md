# Document persistence lifecycle review

Date: 2026-12-13  
Branch: `prep/marketplace-package-fixes`  
Status: source review completed; automated and PostgreSQL concurrency tests not executed.

## Invariants confirmed by source inspection

- `getDocumentState()` reads the document snapshot and its update journal in one PostgreSQL `REPEATABLE READ READ ONLY` transaction, preventing a mixed snapshot/journal view across concurrent commits.
- `appendUpdate()`, `compactDocument()`, and `storeSnapshot()` lock the parent document row with `FOR UPDATE`, serializing document mutations for the same session/document.
- Incremental update receipts are stored separately from journal rows, so compaction can delete represented update bytes without discarding idempotency history.
- Full snapshot transfers allocate a revision from the same PostgreSQL sequence used by journal updates. The committed revision is recorded in the document snapshot, transfer receipt, outbox event, and PostgreSQL notification.
- Snapshot compaction only removes journal rows at or below the validated committed boundary; later updates remain available for replay.
- Realtime gateway reconciliation reads authoritative persisted state after registering the local document entry, and committed event handling is serialized through the entry write queue.

## Test-source correction

The PostgreSQL outbox integration test contained an invalid PL/pgSQL dollar-quote delimiter in the dead-letter audit rejection trigger. The function body now uses the valid `$$ ... $$` delimiter. The current branch file was fetched again by commit SHA and both PL/pgSQL function declarations were checked.

This was a source correction only. The integration test has not been executed.

## Remaining acceptance work

1. Run the persistence unit tests and PostgreSQL integration suite against a real PostgreSQL instance.
2. Exercise two gateways racing an incremental update against snapshot transfer and compaction.
3. Verify restart/reconnect replay after a snapshot commit that advances the global sequence.
4. Exercise database disconnects during append, compaction, snapshot transfer, and outbox publication.
5. Confirm idempotency receipts remain correct after repeated compaction and retry.
6. Run the full CI matrix and package validation after CI resources are confirmed available.

## Execution and release controls

- No GitHub Actions workflow, remote build, deployment, PR, merge, tag, or release was initiated.
- Tests are authored but not executed.
- The project remains pre-alpha; this review does not constitute production or V1.0.0 acceptance.

## Follow-up: global sequence gaps and competing snapshots

A second pass found an integration assertion that incorrectly expected a transferred snapshot to reuse the latest document revision. PostgreSQL sequence values are not rolled back when a transaction aborts, so a failed write can leave a legitimate gap. Snapshot transfer allocates a fresh value from the same sequence used by journal updates; the test now expects revision 7 after the preceding rollback gap and verifies the persisted `snapshot_sequence` and outbox payload agree.

The PostgreSQL integration scenario now also submits two snapshot transfers concurrently with the same expected revision. It asserts exactly one commits, the other is rejected as stale, and the durable revision advances exactly once. This is a regression test added to source; it has not been run because CI/database execution remains paused.


## Follow-up: recovery after a missed cross-gateway event

Added a realtime regression scenario for the event-stream gap path. It starts with an already-connected client, persists a document update without delivering its event to that gateway, compacts the first revision into a durable snapshot, and appends a later journal update. The simulated stream-gap callback must close the stale client and reconcile before the gateway is marked ready again. A reconnect then opens the document and verifies that the restored Yjs state contains both the compacted snapshot content and the later journal content.

This test exercises the gateway recovery contract using the in-memory repositories and a controlled event-transport stub. It does not replace the still-required PostgreSQL/two-gateway acceptance test. The test has been added but not executed.


## Follow-up: invalidate replicas after committed-event fan-out failure

A failure while loading authoritative document state during committed-event fan-out previously closed the current document subscribers but left the potentially stale document entry cached. A reconnect could therefore reuse the stale in-memory replica instead of rebuilding from durable storage.

The failure path now invokes the gateway-wide fail-closed cleanup: connected clients are terminated, cached document replicas are destroyed and removed, and the next document open must load the persisted snapshot and journal again. A regression test injects a transient durable-state read failure after an external update has committed, then reconnects and verifies that the committed content is restored from storage rather than the stale cache.

The source change and test are committed; execution remains pending while CI/database runs are paused.


## Follow-up: serialize gateway lease cleanup with reconnect registration

A recovery race was identified in the fail-closed cleanup path. It removed all presence leases for a gateway asynchronously, while new WebSocket connections could register fresh leases immediately. If the cleanup completed after a reconnect registered, it could erase the new connection's lease and make a live participant appear offline.

Gateway cleanup is now serialized through a promise chain. New connections wait for the pending gateway cleanup before registering presence. A regression test holds the cleanup operation open, attempts a reconnect, verifies that no new lease is registered early, then releases cleanup and confirms registration proceeds afterward.

The implementation and regression test are committed but have not been executed.

## Follow-up: serialize cleanup against in-flight presence registration

A second race remained after the reconnect-ordering fix: a connection could pass the cleanup-promise wait and begin `joinPresence()`; an event-loss recovery could then enqueue `removeGateway()` while that registration was still in flight. The cleanup could consequently delete the lease created by the overlapping registration.

The gateway now queues the complete presence-registration operation on the same promise chain used by gateway-wide lease cleanup. This establishes one ordering for both directions: registrations already in flight settle before a later cleanup, and registrations arriving during cleanup wait until cleanup completes. A regression scenario blocks the second `joinPresence()`, triggers fail-closed recovery, and checks that cleanup starts only after the registration settles and that no active lease remains afterward.

The regression test was authored but has not been executed. No CI, build, deployment, or remote workflow was run.

## Follow-up: reconcile durable state on duplicate update retries

An idempotent update receipt can be found before the repository checks the caller's expected document sequence. This is intentional for retry safety, but it means a retry can reach a gateway whose local replica missed other commits. Previously, the gateway applied and broadcast only the retried update, leaving connected peers without intervening durable changes and leaving the gateway sequence stale.

Duplicate retries now trigger a consistent `getDocumentState()` read inside the document write queue. The gateway applies the authoritative snapshot and journal, verifies that the durable sequence covers the original receipt, updates its local sequence, and fans out the Yjs delta from its pre-reconciliation state vector. The original operation ACK still returns the receipt's original sequence. Large reconciliation deltas use the existing chunked transfer path.

A regression test seeds a remote commit and the retried operation directly in durable storage while leaving the gateway replica stale, then verifies that a connected peer receives both changes after the retry. The test has been authored but not executed.


## Follow-up: serialize local and remote awareness reconciliation

A concurrency review found that cross-gateway awareness notifications were serialized through a per-document queue, but a local WebSocket awareness write updated the in-memory cache directly. If an older authoritative read was already in flight, it could complete after the local write and temporarily overwrite the newer cursor/selection state.

Local awareness writes now request an authoritative refresh through the same per-document queue used by remote notifications. The refresh excludes the originating socket from its fan-out, preserving the existing sender behavior. A regression test blocks an older awareness read, commits a newer local state, then checks that peers observe the snapshots in serialized order and finish on the newest state.

The regression test has been authored but not executed. No CI, build, deployment, or remote workflow was run.

## Follow-up: serialize gateway shutdown against presence registration

A final lifecycle review found that normal gateway shutdown called `removeGateway()` directly, outside the promise chain already used to serialize `joinPresence()` and event-loss cleanup. If shutdown overlapped a registration already inside `joinPresence()`, the cleanup could run before that insert committed. The connection handler had a later closed-socket cleanup path, but shutdown itself did not wait for the in-flight registration to settle.

The shutdown path now appends its final `removeGateway()` operation to the same serialized lifecycle chain and awaits that operation before completing. This makes shutdown wait for any registration already in progress and ensures the final gateway-wide cleanup runs afterward.

A regression test, `gateway shutdown waits for in-flight presence registration before removing leases`, blocks the second registration, starts shutdown, verifies shutdown does not settle or begin cleanup early, then releases the registration and asserts cleanup ordering and an empty active-presence result.

The regression test is authored but **not executed**. No CI, build, deployment, PR, merge, tag, or release was run.

## Follow-up: preserve Pub/Sub reconnect backoff after empty SSE handshakes

The Upstash wakeup transport previously reset its exponential reconnect-attempt counter immediately after receiving an HTTP-successful SSE response. If the stream then ended before delivering any valid wakeup message, each retry reset the counter and scheduled another attempt at the minimum one-second delay. Repeated short-lived SSE handshakes could therefore cause unnecessary reconnect traffic.

The transport now resets the backoff only after it receives a valid Pub/Sub message on the configured wakeup channel. A successful handshake followed by EOF, malformed/no useful messages, or another stream failure leaves the accumulated backoff intact.

A regression test, `Upstash Pub/Sub reconnect backoff grows when SSE handshakes repeatedly end without messages`, simulates two accepted SSE handshakes that immediately close and verifies that the third attempt is not made at the old one-second cadence.

The regression test is authored but **not executed**. No CI, build, deployment, PR, merge, tag, or release was run.

## Follow-up: isolate optional Pub/Sub wakeup failures from durable stream health

The Upstash transport treats Pub/Sub SSE as a latency optimization; independent XREAD polling remains the durable delivery and recovery path. However, SSE handshake/reader failures were previously sent through the same `onError` callback used for durable polling failures. The realtime gateway interprets that callback as loss of event-stream health and disconnects active clients, even when XREAD polling is healthy.

The transport now reports optional SSE failures through a separate optional `onWakeupError` callback. The existing `onError` callback remains reserved for durable polling failures. Reconnect attempts continue with exponential backoff, while the polling path remains active.

The existing missed-event replay regression now asserts that an SSE stream drop is reported only through `onWakeupError`, does not invoke fatal `onError`, and still recovers the event through the independent stream cursor. The test is authored but **not executed**.

## Follow-up: validate Upstash stream IDs and monotonic cursor advancement

The stream parser previously checked only that an XREAD entry contained a string ID. A malformed ID could therefore be accepted as the subscriber cursor. It also trusted the response ordering and could accept an entry at or behind the current cursor, risking cursor regression or repeated delivery if the upstream response was malformed.

The parser now requires every returned entry ID to match the Redis Stream `milliseconds-sequence` format. Before handling any event, the poller verifies that every ID is strictly greater than the preceding cursor and than the prior entry in the same batch. Invalid batches fail before any event handler runs or the cursor advances.

A regression test covers both a malformed ID and a validly shaped but regressing ID. The test is authored but **not executed**.

## Follow-up: linearize document writes with participant permission changes

A final role lookup in the WebSocket message queue was not sufficient to close the authorization race: a participant could be demoted after that lookup but before the document update or snapshot transfer committed.

Document persistence now receives the acting participant ID. PostgreSQL append and snapshot transactions first acquire shared locks on the active session and participant rows and verify that the session remains active and the participant still has the owner/editor role. Role changes and session closure already lock the session row for update, so the competing operations are serialized: a write that acquires the lock first commits before the demotion; a demotion that commits first prevents the write. The document row is locked only after authorization, preserving a consistent lock order for these operations.

The in-memory runtime applies the same owner/editor check at the persistence boundary through an injected authorization callback. Realtime incremental updates and full snapshot transfers now both pass the participant identity. Unit regressions cover denied incremental writes and denied snapshot transfers for viewers, plus the allowed editor path and PostgreSQL lock ordering.

These tests are authored but **not executed**. The PostgreSQL locking behavior still requires validation against a real PostgreSQL instance with concurrent role-change and write transactions.

## Follow-up: review session mutation lock ordering

The authorization review was extended to every PostgreSQL session mutation that can change the validity of a document writer. The current implementation uses the session row as the serialization point:

- `changeParticipantRole()` locks the active session row with `FOR UPDATE` before changing a participant role.
- `leaveSession()` locks the session row before deleting a participant or closing the session and deleting all participants.
- `joinSession()`, invitation rotation, and invitation revocation also lock the session row before changing session membership or invitation state.
- Document append and transferred-snapshot persistence acquire `FOR SHARE` on the same session row and the acting participant row before locking the document row.

This establishes a consistent session-first ordering for the role-change/closure paths and document writes. A write holding the shared session lock can finish before a role change or closure obtains its update lock; if the role change or closure obtains its lock first, the later document authorization read observes the changed role/status or missing participant and rejects the write. The WebSocket connection's cached role is therefore not the authority for durable writes.

No additional source change was justified by this inspection. The remaining critical verification is an actual PostgreSQL concurrency test that races `appendUpdate()` and `storeSnapshot()` against `changeParticipantRole()`, non-owner `leaveSession()`, and owner session closure, asserting that each result follows the lock winner and that no write commits after a completed revocation. The existing mocked SQL tests do not prove PostgreSQL row-lock behavior.

These concurrency scenarios have not been executed. CI resources remain unavailable, so no CI, build, deployment, PR, merge, tag, or release was run.
## Follow-up: in-memory authorization is not yet linearizable

A comparison of the PostgreSQL and in-memory persistence paths found an important parity gap. The PostgreSQL adapter acquires row locks in the same transaction that commits a document write. The in-memory adapter instead awaits an `authorizeWrite` callback and then mutates its document maps after that callback returns. The runtime callback reads the current session and role, but it does not hold a lock shared with `changeParticipantRole()` or `leaveSession()` through the subsequent document mutation.

Consequently, the in-memory path has a time-of-check/time-of-use window: a role change or participant removal can occur after the callback has approved a writer but before the document repository mutates its journal or snapshot. The current unit test proves denial when the callback observes the viewer role; it does not prove linearizability when revocation races an already-approved write.

This does not invalidate the PostgreSQL row-lock design, but it means the in-memory runtime must not be described as providing the same concurrency guarantee yet. The safe follow-up is to introduce a per-session serialization primitive shared by session mutations and document write commits, or to move the authorization-and-write operation behind a single repository boundary. Add deterministic race tests for append and snapshot against role downgrade, participant departure, and session closure before claiming parity.

No code change was made in this pass because adding an isolated lock to either repository would not coordinate both sides and could create a false sense of safety. The in-memory path remains suitable only for development/testing, not as evidence of production-grade revocation linearizability. These race tests have not been executed.
## Follow-up: shared in-memory session-operation serialization

The in-memory time-of-check/time-of-use window has been addressed by introducing `SessionOperationCoordinator`, a per-session promise queue shared by `InMemorySessionRepository` and `InMemoryDocumentRepository` in the runtime.

- `appendUpdate()` and `storeSnapshot()` now hold the session queue across authorization and the in-memory document mutation.
- `changeParticipantRole()` and `leaveSession()` use the same queue, so role downgrade, participant departure, and owner-driven session closure cannot overtake an already-authorized write.
- The runtime constructs one coordinator and injects the same instance into both repositories. Standalone repository construction remains supported with a private default coordinator; callers that need cross-repository ordering must explicitly share one instance.
- Added a deterministic regression test that blocks authorization, starts a concurrent role revocation, verifies revocation waits, then confirms subsequent writes are denied.

Static source checks confirmed the two document write methods and two session mutation methods use the coordinator, runtime shares the instance, the persistence export exists, and the regression test is present (5/5). This is source inspection only: the test has not been executed. Additional deterministic coverage is still needed for snapshot-vs-revocation, participant departure, and owner session closure, followed by the full test suite when CI resources are restored.
### Additional race coverage authored

The in-memory persistence test suite now builds the real `InMemorySessionRepository` and `InMemoryDocumentRepository` with one shared coordinator. Deterministic gates exercise:

- Incremental document append already inside authorization while the owner downgrades the editor to viewer; the append completes first, then the downgrade, and subsequent writes are denied.
- Snapshot transfer already inside authorization while the owner closes the session; the snapshot completes first, then closure, and subsequent snapshot writes are denied.

These tests are authored but remain unexecuted due the CI resource freeze. They complement, rather than replace, runtime and PostgreSQL multi-process acceptance.
- Type declarations now expose `SessionOperationCoordinator` and the shared-coordinator/authorization options on both in-memory repositories, keeping the JavaScript runtime contract visible to TypeScript consumers.

- Added dedicated coordinator tests for per-session FIFO ordering, independence between sessions, and recovery after a rejected queued operation. These tests are authored but not executed.

## Follow-up: complete in-memory session/document queue coverage

The shared coordinator now covers all in-memory session mutations that can affect membership, authorization, invitation validity, or credentials:

- Participant join, role change, departure/session closure.
- Invitation rotation and revocation.
- Refresh-token rotation, rechecking the token family after the operation reaches its serialized position so a queued departure cannot be followed by credential recreation.

All in-memory document operations now use the same per-session queue: initialization, snapshot/state/update reads, incremental append, compaction, snapshot transfer, and deletion. This gives reads and destructive maintenance operations an ordering point relative to pending writes.

An additional fail-closed guard rejects append/snapshot writes without `participantId` whenever the in-memory repository has an authorization callback configured. This closes the prior optional-identity bypass in the in-memory runtime. The document repository declarations now include the participant identity option and the snapshot-transfer method.

Regression tests authored for queued compaction, deletion, reads, participant joins, invitation revocation, refresh rotation after departure, and missing-identity denial. Existing role-downgrade and owner-closure races remain covered. Static source checks confirmed all eight session/document mutation groups, all in-memory read/init methods, runtime coordinator sharing, type declarations, and ten targeted document/session regression cases plus two coordinator queue tests. None of these tests have been executed; CI/build remains intentionally paused pending confirmation that CI resources are available.
The in-memory document repository now also refuses construction with an `authorizeWrite` callback unless an explicit coordinator is supplied. This prevents callers from accidentally enabling authorization while retaining an isolated private queue; the TypeScript constructor overloads express the same requirement. Runtime wiring supplies the exact same coordinator instance to both repositories.
