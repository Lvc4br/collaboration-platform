# Document ACK tracker extraction

Date: 2026-12-22  
Branch: `prep/marketplace-package-fixes`

## Change

The extension's inline pending-ACK map and its timeout/settlement lifecycle were extracted into `apps/vscode-extension/src/document-ack-tracker.js`.

The tracker now owns:
- registration before the send callback runs;
- the 15-second default ACK timeout;
- rejection of a duplicate in-flight wait for the same operation ID;
- settlement only when both operation ID and socket identity match;
- settlement of pending operations when their owning socket closes;
- cleanup of all pending waits when the connection is stopped.

`RealtimeConnection` delegates ACK waiting and settlement to this internal module. The extension's public activation exports and wire protocol were not changed.

## Tests added (not executed)

`apps/vscode-extension/test/document-ack-tracker.test.mjs` adds focused tests for:
- matching operation/socket settlement;
- timeout while the socket remains available;
- duplicate in-flight wait rejection and retry after timeout;
- preventing a superseded socket from settling a replacement socket's operation;
- cleanup of all pending waits.

Important idempotency detail: a delayed ACK received on the same current socket with the same operation ID is still a valid confirmation of that idempotent operation. It must not be rejected merely because a retry was sent. Socket identity prevents an old connection from settling a wait owned by a replacement connection; operation ID identifies the durable logical operation across retries.

## Validation status

- Source and test files were fetched back from the target branch after commits.
- Tests were written but **not executed**.
- Lint script was updated to syntax-check the new module, but lint was **not executed**.
- No GitHub Actions workflow, build, VSIX package, deployment, or release was run.
- No PR was merged and `main` was not modified.

## Remaining validation

1. Run the extension test suite when the user confirms CI/build resources are available.
2. Execute the new real-WebSocket test when local/CI test resources are released; its 35 ms timeout is a deterministic test override, while production retains the 15-second default.
3. Validate reconnect behavior through the full VS Code extension host and production server, including stale-socket frames.

## WebSocket frame integration follow-up

The ACK tracker now parses realtime frames and routes `document.update.ack`, `document.transfer.ack`, `document.update.rejected`, and operation-scoped `protocol.error` events using the socket identity supplied by the extension's current socket message handler. The extension still performs its existing stale-socket guard before passing a frame to the tracker.

An additional real-WebSocket test was written using the extension's existing `ws` dependency. It opens a loopback WebSocket server/client, withholds the first ACK until the client's 35 ms ACK timeout expires, verifies the connection remains open, retries using the same operation ID, and then sends the delayed ACK. This models the server's idempotent confirmation arriving during a retry; the ACK is valid because both attempts represent the same durable logical operation.

Additional test coverage also routes rejection and protocol-error frames to the matching pending operation.

These tests are **written but not executed**. They exercise the tracker over a real WebSocket transport, but do not instantiate the full VS Code extension host or the production server's realtime handler. End-to-end validation against the server remains outstanding.

## Server-side idempotency review

The production realtime handler derives the document update receipt key from the authenticated participant ID and the client `operationId`. The document repository stores a payload hash and original server sequence for that receipt. A retry with the same key and same bytes returns the original sequence; a retry with the same key and different bytes is rejected by the repository rather than appended.

The existing realtime integration test already covers the successful duplicate case: the second submission receives the original ACK sequence and the durable journal still contains one update. A new regression test, `reusing a document operation ID with different content is rejected without a second append`, covers conflicting payload reuse: it expects `document.update.rejected` and verifies that the durable journal remains a single entry.

- Server idempotency implementation inspected; no production code change was needed.
- Regression test added; **not executed**.
- Existing duplicate-success integration test remains in place; **not executed**.
- This server test uses the in-memory document repository. PostgreSQL-backed behavior is implemented with a durable receipt table and hash check, but was not exercised here.
- Full extension-host reconnect and multi-gateway production validation remain outstanding.

## PostgreSQL idempotency serialization follow-up

Reviewed the PostgreSQL append path. Each append transaction locks the parent `collaboration_documents` row with `SELECT ... FOR UPDATE` before reading the idempotency receipt. For writes to the same session/document, PostgreSQL therefore serializes the receipt lookup and append decision across independent database connections/gateways. A matching receipt returns its original sequence before expected-sequence validation or any update/receipt/outbox insert; a hash mismatch aborts the transaction.

Added a persistence regression test, `Postgres duplicate retries return the original receipt after locking the document row`. It verifies the lock-before-receipt query order, original sequence response, and absence of duplicate journal, receipt, outbox, or notification writes.

Limitations:
- The new test uses a deterministic PostgreSQL client mock; it verifies query ordering and branch behavior, not real database lock scheduling.
- No live PostgreSQL concurrency test or multi-gateway stress test has been run.
- Real PostgreSQL verification remains a release gate and must be run when test/CI resources are available.
- Tests remain **written but not executed**; no Actions, build, package, deploy, or release was run.


## Gateway crash and outbox recovery review

Reviewed the realtime write path and durable event path:

- A document update is committed with its journal row, idempotency receipt, and `document.updated` outbox row in the same PostgreSQL transaction. `pg_notify` is issued from that transaction; it is a wake-up signal, not the durable event itself.
- The gateway acknowledges the operation after the append transaction returns, then updates its local Yjs replica and requests outbox dispatch. A process crash between commit and local replica mutation therefore does not erase the committed update or its outbox record; a restarted gateway reconstructs the document from the durable snapshot/journal.
- Other gateways reconcile from `getDocumentState()` when they consume a committed event, and evict cached replicas if authoritative reconciliation fails. Existing tests already cover out-of-order/duplicate events and a commit racing with replica registration.
- `requestOutboxDispatch()` serializes dispatch calls and absorbs a rejected call so a later trigger can still run. The next triggers include subsequent document/presence activity and the periodic presence maintenance loop. This is opportunistic recovery, not a substitute for an independently scheduled dispatcher.

Added regression test: `outbox dispatch queue accepts a later trigger after a failed dispatch`. It forces the initial dispatch attempt to reject, then causes a subsequent presence join to request dispatch again and verifies the queue proceeds.

Limitations and remaining risks:
- The new regression test is **written but not executed**.
- The test verifies recovery after a rejected promise, not recovery from a dispatcher that remains pending forever. A never-settling dispatch promise would hold the serialized queue; production dispatch timeout/lease bounds must be verified in the concrete dispatcher implementation.
- No live PostgreSQL crash/restart test, Redis/PostgreSQL notification-loss test, multi-gateway process test, or outbox lease-expiry test was run.
- The outbox row is durable only if the production deployment has `outboxEnabled: true` and a functioning dispatcher/consumer. Deployment configuration still needs an explicit verification gate.


## Outbox dispatcher lease-timeout hardening

A concrete recovery gap was found in the Upstash REST publisher: `dispatchOutboxBatch()` awaits `transport.publish()` before acknowledging or retrying the claimed row, but the Upstash command wrapper previously had no request deadline or abort signal. A stalled REST request could therefore keep the worker promise pending beyond the 30-second default lease. The row would eventually become reclaimable by another worker, but the original invocation could remain stuck and cleanup could be delayed.

Implemented a bounded REST command timeout in `createUpstashStreamsTransport()` (default 10 seconds; configurable from 100 ms to 120 seconds). Each command now has an `AbortController`; the timeout aborts the underlying fetch and returns a bounded error to the dispatcher, allowing its normal lease-guarded retry path to run. The timeout is applied to command requests (including XADD, wakeup PUBLISH, and stream reads), not the long-lived Pub/Sub SSE connection, which has its own lifecycle controller.

Added regression test: `Upstash command requests abort after the configured timeout`. It verifies both rejection and the actual aborted signal. **Written, not executed.**

Operational caveat: the 10-second default is below the 30-second default outbox lease, but production deployments should keep `requestTimeoutMs` comfortably below their configured lease. PostgreSQL acknowledgement/retry query deadlines and real Upstash outage behavior still need integration validation.

## PostgreSQL outbox query deadline hardening

The scheduled outbox worker now configures node-postgres `statement_timeout` on its short-lived pool. The default is 5 seconds and can be overridden with `COLLABORATION_OUTBOX_DB_STATEMENT_TIMEOUT_MS` (accepted range: 100–20,000 ms). This bounds PostgreSQL statement execution for claim, acknowledge, retry, startup probe, and migration statements on those worker connections; it is a server-side PostgreSQL statement deadline, distinct from the client-side connection timeout.

The default database deadline is below the 30-second default outbox lease and the 10-second Upstash REST command deadline. Operators must preserve this relationship when overriding the values: the database statement timeout and transport request timeout should both remain comfortably below the lease, leaving time for retry bookkeeping and cleanup. This worker-pool setting does not automatically configure other gateway pools or arbitrary callers of `PostgresOutboxRepository`.

Added regression coverage for the default pool option and invalid timeout configuration. Tests are **written but not executed**. This configuration-level test does not prove behavior against a live PostgreSQL server; query cancellation, pool shutdown under network partitions, and lease behavior still require integration validation.


## Scheduled worker shutdown review

The scheduled worker waits for the dispatch batch to settle before entering cleanup. The batch uses `Promise.allSettled` for every claimed event, so a failed acknowledgement/retry is surfaced only after sibling event handlers have completed. Upstash command fetches have an abort deadline, and the scheduled PostgreSQL pool has a server-side statement timeout.

Cleanup now starts transport closure and PostgreSQL pool shutdown independently with `Promise.allSettled`. A failure in one cleanup operation is therefore recorded without preventing the other close operation from being initiated. Existing error aggregation preserves the dispatch failure and all cleanup failures.

Scope and remaining limitation:
- The scheduled worker does not create subscribers; its transport close normally has no long-lived SSE reader to stop.
- This is orderly cleanup after the batch settles, not a hard process-shutdown protocol. There is no worker-wide AbortSignal or platform SIGTERM integration yet.
- PostgreSQL `statement_timeout` bounds server-side statement execution, but does not prove that a client connection or `pool.end()` will resolve under every network partition or driver/socket failure.
- A forced termination can still leave a claimed row leased until `locked_until`; it becomes eligible for reclaim after lease expiry. Delivery remains at-least-once, so downstream consumers must deduplicate by stable event ID.
- No live shutdown, process-kill, network-partition, or lease-expiry test was run. All automated tests remain **written, not executed**.


## Outbox lease fencing and aggregate-order review

Reviewed claim/reclaim, concurrent dispatch, ordering, and consumer behavior.

Findings:
- The PostgreSQL claim query uses `FOR UPDATE SKIP LOCKED`, so independent workers can claim different eligible rows without waiting on the same row.
- A candidate is withheld while any lower-sequence event for the same aggregate remains unpublished. This preserves per-aggregate publication order even when workers claim concurrently. A dead-lettered earlier event intentionally blocks later events for that aggregate until an operator explicitly replays it; silently skipping it would violate the ordering contract.
- Expired leases are reclaimable when `locked_until <= NOW()`. A publish that succeeds but whose acknowledgement loses the lease can be delivered again. This is at-least-once delivery, and the durable `event_id` remains unchanged across retries.
- Document consumers ignore events at or below the replica's last sequence and reconcile from the authoritative document journal/snapshot before broadcasting. Presence consumers refresh authoritative presence state rather than applying the payload as an independent mutable delta.
- A fencing weakness existed: lease finalization was guarded by `workerId` and expiry only. If the same worker identity reclaimed an expired row, a delayed first attempt could match the second lease's worker ID and incorrectly acknowledge or retry it.

Implemented lease fencing:
- Added migration `016_outbox_lease_fencing.sql` with a nullable UUID `lease_token`.
- Every claim generates a fresh random token and stores/returns it with each claimed event.
- Acknowledge and retry now require the exact token as well as worker identity and an unexpired lease; both clear the token when releasing the row.
- Dead-letter replay also clears any stale token.
- The dispatcher passes the claim token through both success and failure finalization paths.

Regression coverage was updated for claim token propagation, lease-token predicates, and stale finalization attempts from the same worker identity. Tests are **written but not executed**. No live multi-worker PostgreSQL race, lease-expiry timing test, Redis duplicate-delivery test, or consumer process-restart test was run. The migration has not been applied to a live database.

Operational requirement: deploy migration 016 before running code that expects the `lease_token` column. Keep request/statement timeouts below the lease duration; fencing prevents stale finalization but does not prevent duplicate external publication when a lease expires during a publish. Downstream consumers must continue deduplicating by stable event ID and/or aggregate sequence.

## Consumer restart, replay, and stream-trimming recovery review

Reviewed the durable Upstash stream consumer and the realtime gateway lifecycle. The current design deliberately does **not** persist a per-gateway Redis consumer-group cursor and does not use `XREADGROUP`. Each gateway reads independently with `XREAD`, so every live gateway receives the full event stream. Its cursor is process-local.

This is intentional because a restarted gateway rebuilds correctness from PostgreSQL rather than trusting a stale Redis offset:

1. On gateway startup, capture the current stream tail with `captureCursor()`.
2. Reconcile expired presence leases in PostgreSQL and request outbox dispatch.
3. Subscribe from the previously captured cursor. Events committed while lease reconciliation was running remain after that cursor and are replayed.
4. Document replicas are loaded lazily from the authoritative PostgreSQL snapshot and journal when a client opens a document. Thus events older than the captured startup cursor are represented by durable state, not replayed from Redis.
5. Presence events trigger authoritative presence/awareness reads; they are not applied as independent mutable deltas.

Within a running process, the Upstash subscriber advances its in-memory cursor only after `onEvent` resolves. If a handler fails partway through a batch, the next poll resumes after the last successfully handled stream entry. A crash after a handler's side effect but before cursor advancement can redeliver that event; handlers therefore need to remain idempotent. Document handling checks the durable aggregate sequence and reconciles from PostgreSQL, while presence handling refreshes authoritative state.

Stream trimming has a separate recovery path. The subscriber checks the oldest retained stream ID before and after reads. If its cursor has fallen behind, it refuses to silently skip entries and requires `onGap`. The gateway's handler captures a fresh tail cursor before cleanup, closes existing realtime clients, evicts cached document replicas, removes this gateway's presence leases, expires stale leases, and requests outbox dispatch. Clients must reconnect; document state is rebuilt from PostgreSQL. Capturing the new cursor before cleanup keeps events generated by cleanup visible to the resumed subscriber.

Existing regression coverage was located for:
- independent `XREAD` delivery to multiple gateways;
- advancing the cursor only after successful event handling;
- replay after a partial handler failure from the last successfully handled ID;
- stream-trim detection and refusal to skip without reconciliation;
- rejecting a recovery cursor that regresses or precedes the retained stream;
- gateway startup ordering (capture cursor, reconcile, subscribe);
- rebuilding a document from its compacted snapshot plus journal tail after stream-gap recovery.

Assessment:
- A durable Redis consumer cursor is **not currently required** for the documented startup model, provided PostgreSQL remains the source of truth and the startup/gap reconciliation barriers remain intact.
- Redis stream entries are a cross-gateway notification/replay mechanism, not the canonical document or presence database.
- Delivery is at-least-once, not exactly-once. Stable event IDs and aggregate sequence checks remain essential.
- The stream's approximate `MAXLEN` trimming and the recovery callbacks still require production configuration and live outage/trim testing. A real process-kill/restart test with multiple gateways and Upstash/PostgreSQL was not run.
- The located automated tests are **written but not executed**. No CI, build, migration, deployment, or release was run.

No consumer implementation change was made in this pass: the inspected code already implements the startup cursor barrier, per-process replay cursor, authoritative PostgreSQL rebuild, and explicit stream-gap recovery. Adding a persistent cursor without changing that architecture would create a second recovery authority and could make stale offsets less safe than the current rebuild model.

## Outbox lease-fencing test-fixture correction

A source-only review of the lease-fencing test file found that the dispatcher success fixture did not include the newly required `leaseToken` and returned the same claimed event on every claim. With the dispatcher's bounded multi-batch loop, that fixture would have exercised repeated claims rather than the intended single-event assertion. Corrected it to return one event with a deterministic lease token and then an empty batch.

Also aligned the sibling-failure fixture with the current lease-token contract and clarified the stale-attempt case: an old attempt must not finalize a renewed lease even when the worker identity is unchanged. The test source was fetched back after the commits. These are fixture corrections only; the tests remain **not executed**.

## Fresh lease-token regression coverage

Added a focused regression test that performs two claims using the same worker identity and asserts that each claim request receives a valid, distinct UUID fencing token. This guards against accidentally reusing a worker-scoped token when a worker reclaims a lease. The test source was fetched back from GitHub; it has **not been executed**.



## Lease-fencing integration fixture compatibility

A persistence integration-test review found that the PostgreSQL outbox integration fixture still called `acknowledge()` and `retry()` using the pre-fencing argument contract. The repository now requires the exact `leaseToken` returned by each claim, so those legacy calls would fail validation before exercising PostgreSQL behavior once the integration test is enabled.

Updated `packages/persistence/test/outbox.integration.test.mjs` to pass the claim's token through ordered ACKs, wrong-owner and duplicate ACK checks, expired-lease ACK/retry checks, reclaimed-lease ACK, retry/dead-letter transitions, and replay ACK. The integration test now also asserts that migration `016_outbox_lease_fencing.sql` is included in the applied migration set.

- This was a test-fixture compatibility defect, not a production repository defect.
- The integration test remains **not executed**; it is gated by `COLLABORATION_TEST_DATABASE_URL` and requires a real PostgreSQL test database.
- No migration was applied to a live database; no Actions, build, VSIX, deployment, or release was run.


## Lease-token input validation hardening

A final source review found that lease-token validation checked only for 36 hexadecimal/hyphen characters. That accepted malformed UUID strings (including invalid version/variant positions) even though claim generates RFC 4122 UUID v4 tokens with `randomUUID()`.

Tightened the ACK/retry boundary to accept the canonical UUID v4 shape only. Added a regression test covering malformed version, variant, non-UUID and compact values; it asserts both `acknowledge()` and `retry()` reject them before issuing any database query.

- Source and regression test committed to the working branch.
- Tests are **written but not executed**.
- This validation is input hardening; database lease ownership remains enforced by worker ID, exact token equality, and unexpired lease predicates.


## Gateway maintenance-task shutdown fencing

A lifecycle review found that clearing the gateway's heartbeat intervals did not join callbacks that had already started. The gateway awaited its outbox dispatch queue and presence-registration cleanup, but an in-flight presence heartbeat could still be executing repository operations and enqueue a dispatch while shutdown progressed toward transport and database teardown.

Hardened the gateway lifecycle:

- Track the active authorization-heartbeat promise and active presence-heartbeat promise.
- Prevent new interval callbacks from starting once `isClosing` is set.
- During close, clear both intervals and await both active maintenance promises before closing sockets or removing gateway presence leases.
- Suppress a new periodic outbox-dispatch request from a presence heartbeat once shutdown has begun. The explicit gateway lease cleanup still requests its own dispatch and is drained by the existing queue barrier.

Added regression test: `gateway shutdown drains an in-flight presence heartbeat before removing leases`. It holds a heartbeat inside the repository, starts shutdown, asserts shutdown remains pending, then releases the heartbeat and verifies shutdown completes only afterward.

- Implementation and test committed and fetched back from the branch.
- Test is **written, not executed**.
- This test uses the in-memory presence repository and a controlled promise gate; it does not prove behavior under a real PostgreSQL network partition or a permanently hung database query.
- No Actions, build, VSIX, migration, deployment, release, PR merge, or change to `main` was performed.

- Follow-up hardening: the presence-heartbeat error path now awaits the serialized gateway lease-cleanup promise instead of launching cleanup fire-and-forget. This keeps the tracked heartbeat task alive until its failure cleanup has settled, so the shutdown join also covers that path.


## Gateway listener-recovery admission serialization

A further lifecycle review found that PostgreSQL listener `onReconnect` callbacks called `presenceRepository.removeGateway()` directly after awaiting the current cleanup promise. That wait alone was insufficient: the direct removal was not installed as the next gateway lifecycle barrier, so a new WebSocket registration could run `joinPresence()` concurrently with recovery cleanup. Depending on transaction ordering, recovery could remove the newly admitted lease while its socket remained connected.

Corrected the recovery path:

- Added one `removeGatewayPresence()` helper that appends gateway lease removal to the same lifecycle promise used by presence registration and event-loss cleanup.
- Routed both document-listener and presence-listener reconnect callbacks through that helper before expiring stale leases and reopening admission.
- Kept cleanup failures observable through the lifecycle promise so a failed recovery cleanup cannot silently mark the gateway healthy.
- Changed the presence-event authoritative-read failure handler to await gateway cleanup rather than leave a rejected cleanup promise unobserved.

Added regression test: `presence listener recovery serializes lease cleanup before admitting new connections`. It blocks the reconnect cleanup, attempts a new connection, and asserts that the new presence registration cannot begin until cleanup is released.

- Source, regression test and this report were committed to `prep/marketplace-package-fixes` and fetched back for verification.
- The regression test is **written, not executed**. It uses an in-memory repository and a controlled promise gate; PostgreSQL concurrency behavior still requires integration testing.
- No Actions, build, VSIX, migration, deployment, release, PR merge, or change to `main` was performed.


## PostgreSQL listener disconnect cleanup observability

A lifecycle review found that the PostgreSQL notification listener intentionally observes rejected asynchronous lifecycle callbacks, but the gateway's document- and presence-listener `onDisconnect` callbacks did not return the cleanup promise. The cleanup was therefore started without being joined by the listener's callback handling, weakening failure observability and making the callback contract inconsistent with the reconnect path.

Updated both disconnect callbacks to return `closeRealtimeClientsForEventLoss()`. The notification listener's existing callback wrapper now observes completion and rejection, while the gateway lifecycle promise remains available for a later reconnect attempt to serialize and retry cleanup.

Added regression test: `PostgreSQL listener disconnect callbacks expose and await gateway cleanup`. It captures both listener lifecycle callbacks, verifies that each returns a promise, awaits both, and checks that their gateway-wide cleanups are serialized and completed.

- Source and regression test committed to `prep/marketplace-package-fixes` and fetched back for verification.
- Test is **written, not executed**. It uses in-memory repositories and does not simulate a real PostgreSQL client disconnect or a database outage during lease deletion.
- No Actions, build, VSIX, migration, deployment, release, PR merge, or change to `main` was performed.


## PostgreSQL notification listener shutdown during reconnect

Reviewed the dedicated LISTEN client lifecycle against runtime shutdown ordering. The listener implementation tracks an in-flight reconnect promise; its unsubscribe operation marks the listener closed, clears the retry timer, waits for the reconnect attempt, and only then detaches handlers/releases the active client. This is important because the runtime deliberately closes realtime subscriptions before ending the shared PostgreSQL pool.

Added a dedicated regression test file, `packages/persistence/test/postgres-notification-listener.test.mjs`, with two controlled concurrency cases:

- Shutdown while `pool.connect()` for a reconnect is still pending: shutdown must wait, and a client acquired after shutdown starts must be released without issuing LISTEN.
- Shutdown while `onReconnect` reconciliation is still pending: shutdown must wait for reconciliation to settle, then release the dedicated LISTEN client and detach its notification handler.

These tests lock down existing lifecycle guarantees; this review did not identify a source defect in the listener's reconnect-close join, so no production source change was made in this slice. Tests are **written, not executed**. They use EventEmitter-based PostgreSQL client doubles, not a live PostgreSQL server or injected network failures. GitHub Actions/build/VSIX remain unrun; no migration, deployment, release, PR merge, or `main` change was made.


## Migration batch rollback and connection release

Reviewed `packages/persistence/src/migrate.js`. The runner acquires one dedicated pool client, starts a transaction, obtains a transaction-scoped advisory lock, applies pending migration SQL and checksum records in lexical order, and commits once at the end. On an error it attempts ROLLBACK while preserving the original migration error, and releases the client in `finally`.

Added regression coverage in `packages/persistence/test/migrate.test.mjs`:

- A later migration statement fails after an earlier migration has executed: the batch must ROLLBACK, must not COMMIT, and must release its client exactly once.
- The migration statement and ROLLBACK both fail: the original migration failure remains the surfaced error and the client release is still attempted exactly once.

This locks down the existing all-or-nothing migration behavior; no migration SQL or production migration-runner code was changed. Tests are **written, not executed**. The mock verifies call ordering and cleanup attempts, not PostgreSQL transactional semantics on a live server.


Runtime-level startup coverage was also added: when the migration transaction cannot begin, `createRuntimeServer` must attempt ROLLBACK, release the migration client, close the partially initialized PostgreSQL pool, and surface the original startup failure. This test uses an injected Pool double and does not run a database migration against a live service.
