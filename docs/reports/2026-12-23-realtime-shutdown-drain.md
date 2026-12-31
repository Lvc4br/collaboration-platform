# Realtime shutdown: drain upgraded sockets and asynchronous work

Date: 2026-12-23

## Finding

The runtime closes the HTTP server before the realtime gateway and closes the PostgreSQL pool only after `realtime.close()` resolves. That ordering is necessary, but it did not by itself prove that realtime had stopped using the pool.

Three lifecycle gaps were identified in `apps/server/src/realtime.js`:

1. A WebSocket upgrade is detached from the HTTP server's ordinary connection accounting. The asynchronous upgrade handler can still be awaiting access-identity/session lookups after the raw upgrade socket has been destroyed.
2. The post-upgrade `handleConnection()` path can still be registering presence or reconciling a session while shutdown is underway.
3. Node's EventEmitter does not await an asynchronous `close` listener. The socket listener performed document-awareness removal and presence-lease removal, but the gateway could continue toward `pool.end()` without joining that asynchronous cleanup. A message already admitted to `socket.messageQueue` could also still be using persistence when the socket closed.

## Change

The realtime gateway now tracks three classes of work:

- pending upgrade authorization handlers;
- post-upgrade connection initialization tasks;
- asynchronous per-socket close cleanup tasks.

Shutdown now:

1. marks the gateway as closing and stops maintenance timers;
2. joins in-flight heartbeat and outbox-dispatch work;
3. destroys pending raw upgrade sockets;
4. terminates connected WebSockets and waits for their close events;
5. waits for pending upgrade handlers, connection initialization, admitted socket message queues, and per-socket persistence cleanup;
6. only then proceeds with gateway-presence removal, subscription teardown, event-transport closure, and WebSocket-server closure.

Per-socket cleanup failures are retained and reported as realtime shutdown failures instead of being silently lost. Upgrade-task rejections are contained and destroy the associated raw socket.

The runtime's existing shutdown ordering remains unchanged: the PostgreSQL pool is closed only after the realtime gateway's close promise settles.

## Additional HTTP lifecycle finding

A second shutdown gap existed at the HTTP layer. The runtime's grace timer can call `server.closeAllConnections()`, which closes client sockets but does not cancel an asynchronous request handler already awaiting repository work. Node's HTTP server close callback tracks connection closure, not completion of the application's async callback.

The HTTP server now tracks its active request-handler promises in a per-server registry and exports `drainCollaborationServerRequests(server)`. The runtime calls this drain after the listener has stopped accepting requests and its connections have closed, but before realtime shutdown and PostgreSQL pool closure. This also ensures HTTP-triggered outbox dispatch requests have completed before the runtime tears down the shared dispatcher and persistence.

A regression test blocks the readiness handler, forcibly closes its HTTP connection, and verifies that the request drain remains pending until the handler settles.

## PostgreSQL LISTEN callback drain

The dedicated PostgreSQL notification listener also dispatched notification and disconnect callbacks as fire-and-forget promises. Unsubscribing detached the EventEmitter handlers and released the dedicated client, but did not join callback promises already started. Those callbacks can perform additional repository queries through the shared pool.

The listener now tracks notification and lifecycle callback promises. Unsubscribe marks the listener closed, waits for any reconnect attempt, detaches the active notification handlers, drains callbacks already admitted, and only then issues `UNLISTEN` and releases the dedicated client. This lets the realtime gateway's existing subscription shutdown step act as a real callback-drain barrier before the runtime closes the shared pool.

Because those callbacks can request another outbox dispatch, the gateway now performs a second serialized-dispatch drain after both PostgreSQL notification subscriptions have detached and drained. This closes a queue-ordering gap where a callback could enqueue work after the earlier shutdown drain.

## Gateway-wide persistence-task drain

The gateway previously waited for socket message queues, heartbeats and PostgreSQL notification callbacks, but did not have one registry for all gateway-owned persistence operations. In particular, an event transport implementation may detach its callback on unsubscribe without waiting for an already-running callback to finish.

The gateway now tracks:
- document-load and reconciliation promises;
- serialized document write and durable fan-out queues;
- session presence synchronization;
- document-awareness synchronization;
- gateway lease cleanup;
- durable event-transport event, error, readiness and gap callbacks.

After socket teardown and all event subscriptions have detached, shutdown drains this task registry to quiescence while the event transport is still open, joins the final gateway lease cleanup, and drains any Outbox dispatch requested by those tasks. Only then does it close the transport and perform a final task/dispatch drain before cached document replicas are destroyed and before the runtime can close PostgreSQL. This ordering matters for adapters whose unsubscribe detaches future callbacks without waiting for callbacks already admitted: an event-loss callback may request a final outbox dispatch as part of presence cleanup, and that dispatch must not race a closed transport.

A related recovery race was corrected: event-loss recovery normally evicts cached document replicas immediately, but when shutdown is already underway it now preserves them until the final drain completes. This prevents an error callback from destroying a shared document while an admitted persistence operation is still using it.

## Regression coverage

Added a realtime regression test that blocks a database-backed `presence.update` operation, starts gateway shutdown, confirms shutdown remains pending after the socket closes, and then releases the operation. Shutdown must not resolve until the admitted message and its socket cleanup have drained.

The existing pending-WebSocket-handshake shutdown test also exercises the upgrade-authorization path with a blocked repository lookup.

- Added an HTTP regression test that blocks a readiness handler, closes its client connection, and verifies the server's request drain waits for the handler to settle.
- Added a persistence regression test that blocks a notification callback and verifies unsubscribe does not issue `UNLISTEN` or release its client until the callback settles.
- Added a realtime regression test that makes a subscription cleanup callback enqueue a delayed outbox dispatch after the first queue drain, then verifies gateway shutdown waits for the final dispatch drain.
- Added a realtime regression test with an event transport whose unsubscribe does not drain callbacks; a blocked durable document fan-out must still prevent shutdown from resolving.
- Added a regression test proving a late event-loss callback can enqueue and complete its final Outbox dispatch before the event transport is closed.


- Added a realtime regression test that blocks `joinPresence`, begins shutdown after registration has been admitted, then releases the registration and verifies shutdown waits and leaves no active lease for the gateway.

## Validation status

- Source and test changes were committed to `prep/marketplace-package-fixes`.
- Tests were added but **not executed**.
- No PostgreSQL integration test, build, GitHub Actions run, VSIX packaging, deployment, release, merge, or change to `main` was performed.
- The regression test uses the in-memory presence repository and a deferred operation; it verifies lifecycle ordering, not real PostgreSQL cancellation or network-failure behavior.

## Remaining review

- The HTTP, PostgreSQL LISTEN and gateway-wide persistence drains intentionally wait for admitted application work. A handler or callback that never settles can delay graceful shutdown; add bounded cancellation/query-timeout semantics before considering a forced drain deadline. Do not abandon active persistence work and immediately close the pool.
- Consider a configurable shutdown deadline for realtime database operations, with an explicit policy that preserves data consistency and makes forced termination visible.
- Verify the behavior with a real PostgreSQL integration environment and Windows/Linux process-shutdown tests when CI resources are available.

- Added a presence-repository regression test for partial lease expiry: when one connection expires, only its activity and awareness become unavailable; another live connection belonging to the same participant remains visible and writable state from the expired connection is rejected.


## Event-loss recovery: safe document-replica retirement

A further recovery race was identified after reviewing the non-shutdown event-loss path. It previously destroyed cached shared-document instances immediately, even when an admitted durable fan-out or awareness operation could still be using one. This differs from the shutdown path: normal recovery must evict replicas immediately from admission, but it must not destroy their underlying state until already-admitted work has settled.

The recovery path now:
- detaches cached replicas and clears the cache immediately, preventing reconnects from reusing potentially stale state;
- captures each detached entry's readiness, write, and awareness queues, plus in-flight document loads;
- schedules replica destruction after those operations settle, without awaiting that retirement from inside the failing callback (which could otherwise self-deadlock);
- rechecks event-stream health after asynchronous document compaction and before publishing a newly loaded replica, preventing a load started before recovery from repopulating the cache afterwards.

A regression test blocks an admitted durable document fan-out, triggers event-loss recovery concurrently, then releases the read. It asserts that the fan-out does not log a replica failure while recovery is retiring the cache.

- Implementation commit: `e13235d389669c43459a0e0319f1d4a3df584e29`.
- Regression test commits: `4061cc0aed3158e443a211f2c2426a5949687da0`, `bcfb648d17cb33b75a6bcbd10ffc788eed16b3e9`.
- Tests remain unexecuted; no build or CI run was attempted.

## Repeated recovery readiness barrier

A further lifecycle race was identified in durable-transport readiness. An `onReady` callback could await one gateway-presence cleanup, then mark the gateway healthy even though a later event-loss or stream-gap callback had already queued another cleanup. That could admit new WebSocket upgrades before all stale gateway leases were removed.

The recovery path now increments a generation whenever normal (non-shutdown) recovery starts. The transport `onReady` callback repeatedly snapshots both the generation and the serialized cleanup promise, awaits that barrier, and rechecks both before reopening document and presence admission. If another recovery starts or replaces the cleanup promise during the wait, readiness follows the newer barrier instead.

- Added regression coverage that blocks two consecutive gateway lease removals, starts an older readiness callback between them, and asserts that the callback remains pending and a new WebSocket upgrade receives HTTP 503 until the second cleanup settles.
- Tests remain unexecuted because CI resources are unavailable.

## Document-load generation isolation

A follow-up review found that checking only the event-stream health booleans was insufficient for document loads. A load admitted before recovery could remain pending while the gateway completed cleanup and became healthy again; when the old read resumed, the booleans alone could allow it to publish a replica from the previous recovery generation. Its unconditional `finally` could also delete a newer in-flight load stored under the same document key.

Document loading now captures the current recovery generation and validates it after asynchronous repository/compaction work before publishing the replica. Its finalizer removes the map entry only if that entry still refers to the same load promise.

- Added regression coverage that holds an old load across event-loss recovery, starts a new-generation load, releases the old load, and verifies a third client joins the new load rather than starting a duplicate.
- Tests remain unexecuted; the test is committed as source coverage only.

## Awareness snapshot fencing after recovery

The awareness synchronization queue already serialized authoritative reads, but its cache-membership check was only performed before awaiting `listAwareness`. Recovery can detach that document entry during the database read. The completion path now verifies that the map still points to the same entry after the await, before mutating the awareness cache or broadcasting a snapshot. This prevents a late read from applying to a retired replica.

This is a defensive lifecycle fence; the stale entry is already excluded from new document admission and is retired after its queue settles. Test execution remains blocked by unavailable CI resources.
