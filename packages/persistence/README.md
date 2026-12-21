# @collaboration-platform/persistence

Persistence boundary for collaboration sessions.

## Adapters

- `InMemorySessionRepository`: deterministic development/test adapter.
- `PostgresSessionRepository`, `PostgresDocumentRepository`, and `PostgresPresenceRepository`: adapters for an injected node-postgres compatible pool.

The package intentionally does not install or construct a PostgreSQL driver. The application owns connection configuration, TLS, pool sizing, secrets, and lifecycle.

## PostgreSQL setup

The server migration runner applies every valid numbered SQL migration in lexical order before opening the HTTP listener. The current sequence extends through `015`; new schema changes must be added as a new migration, never by editing an already-applied migration. Inject the same configured `pg.Pool` into the session, document, presence, rate-limit, and outbox repositories:

```js
import pg from "pg";
import { PostgresSessionRepository } from "@collaboration-platform/persistence";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const repository = new PostgresSessionRepository(pool);
```

The adapter stores only SHA-256 hashes of bearer and invitation tokens. Raw tokens are returned only at creation/join time and are never persisted.

## Transaction and concurrency model

Session creation, joining, role changes, and leaving use transactions. Operations that mutate a session lock its session row with `SELECT ... FOR UPDATE`, serializing concurrent membership and permission changes for that session.

## Operational requirements

- Use TLS for remote database connections.
- Keep `DATABASE_URL` in a secret manager/environment, never in source control.
- Use a least-privilege database role.
- Apply migrations through a controlled deployment process.
- Back up the database and test restoration.
- The production server bootstrap selects PostgreSQL adapters when `COLLABORATION_STORAGE=postgres`; local development defaults to in-memory adapters.


## Realtime presence leases

Migration `004_presence_leases.sql` creates per-connection presence leases scoped by gateway, session, and participant. Migration `005_presence_delete_notifications.sql` notifies gateways about cascaded presence removals. Migration `006_document_awareness_leases.sql` adds ephemeral per-connection document cursor/selection state and cascade notifications. Each WebSocket connection receives its own
UUID lease; this prevents a delayed close event from accidentally removing a
newer connection for the same participant.

`PostgresPresenceRepository` and `InMemoryPresenceRepository` implement:

- `joinPresence({ gatewayId, connectionId, sessionId, participantId, displayName, role, leaseMs })`
- `leavePresence({ gatewayId, connectionId })`
- `heartbeat({ gatewayId, connectionIds, leaseMs })`
- `setActivity({ gatewayId, connectionId, sessionId, participantId, state, cursor })`
- `consumeRateLimit({ sessionId, participantId, eventType, limit })` — atomically consumes a participant-wide event budget shared across gateways.
- `pruneRateLimitBuckets({ limit })` — deletes expired minute buckets in bounded batches.
- `listActive({ sessionId })` — aggregates active connections and the latest activity state/cursor per participant.
- `expireLeases({ limit })` — deletes at most 500 expired leases per call by default; the batch limit is configurable from 1 to 5,000.
- `removeGateway({ gatewayId })`

The default lease duration is 90 seconds and is bounded between 10 seconds and
10 minutes. A gateway should refresh active leases at min(30 seconds, one-third
of the TTL), expire abandoned leases periodically, and remove its own leases
during graceful shutdown. The database foreign keys cascade lease cleanup when a session or
participant is deleted. Join, leave, expiry, and gateway cleanup publish
session/participant identifiers on `collaboration_presence_events` in the
same transaction as the lease mutation; the realtime gateway consumes these events to synchronize room snapshots across instances.


Document awareness persistence is ephemeral and tied to a live presence lease:

- `setAwareness({ gatewayId, connectionId, sessionId, participantId, documentId, state })`
- `removeAwareness({ gatewayId, connectionId, documentId })`
- `listAwareness({ sessionId, documentId })`

Awareness state is limited to 4 KiB, stored as JSONB, and is not part of the
durable document journal. It is deleted when its exact connection closes or
when the parent presence lease expires, leaves, or is removed. The repository
subscribes to both presence and awareness notification channels. PR #60 wires
these leases into document open/close and cross-gateway realtime fan-out.

PostgreSQL awareness and activity writes take a `FOR KEY SHARE` lock on the
active parent lease while checking and inserting/upserting the ephemeral row.
This serializes those writes with lease deletion: a write that wins first is
removed by the lease's cascading delete, while a deletion that wins first
prevents a stale child row from being created. Awareness cascade deletes emit
`collaboration_awareness_events`; the parent lease deletion emits the presence
notification used to refresh participant activity snapshots.


## Distributed participant activity

Migration `007_presence_activity_leases.sql` stores ephemeral `active`, `idle`, or `focused` state and an optional editor cursor per live WebSocket connection. Activity rows are tied to the exact presence lease by a composite foreign key and cascade away when that connection leaves or expires.

`setActivity` accepts only an active lease, validates cursor URI/coordinates, and publishes a compact presence notification in the same transaction. `listActive` chooses the most recently updated activity across all active connections for each participant; if that connection closes, another live connection becomes the source, or the participant returns to the default `active` state. Activity data is ephemeral and is never written to the document journal.


## Distributed realtime rate limits

Migration `008_realtime_rate_limits.sql` stores fixed UTC-minute buckets keyed by session, participant, and event type. PostgreSQL upserts enforce the limit atomically across all gateway processes; a rejected event does not increment the bucket. The bucket expires after two minutes and gateways prune expired rows in bounded batches. The in-memory adapter implements the same contract for multi-gateway tests.


## Durable event outbox

Migrations `011`–`014` add the PostgreSQL event outbox, per-aggregate event sequencing, and audited dead-letter replay. The server writes domain changes and their outbox rows in the same database transaction; dispatch is a separate at-least-once delivery step.

The outbox dispatcher:
- Claims only unpublished, available rows whose lease is absent or expired, using `FOR UPDATE SKIP LOCKED`. Multiple server processes can claim work without taking the same row lock.
- Stores a worker identity and lease deadline. If a process exits before finalizing a claimed event, another process can reclaim it after the lease expires; the claim increments the attempt counter.
- Requires the current worker identity and an unexpired lease for both acknowledgement and retry. A worker whose lease was reclaimed cannot finalize the new owner's work.
- Preserves aggregate ordering: an unpublished earlier sequence blocks later events for the same aggregate. A dead-lettered event remains unpublished and therefore blocks later events until an operator explicitly replays it.
- Delivers at least once, not exactly once. If the transport accepts an event but the process crashes before the database acknowledgement commits, the event can be delivered again with the same durable `eventId`. Consumers must deduplicate by that ID.

Dead-letter replay requires an operator label and a reason; the audit record and reset of retry state are committed in one transaction. Monitor dead-letter growth and lease-loss metrics, and validate recovery and ordering against a real PostgreSQL instance before production acceptance.

### PostgreSQL outbox integration test

The server integration test creates a uniquely named schema, applies the repository migrations
inside that schema, and drops it during cleanup. It uses two independent connection pools
to exercise worker contention, expired-lease recovery, retry scheduling, retry exhaustion,
dead-letter ordering, and audited replay.

Provide a dedicated test database URL (the database role must be allowed to create and drop
schemas), then run the server test suite:

```sh
COLLABORATION_TEST_DATABASE_URL="postgres://user:password@localhost:5432/collaboration_test" npm --workspace apps/server test
```

Without `COLLABORATION_TEST_DATABASE_URL`, the PostgreSQL integration test is skipped;
unit tests remain runnable. Do not point this test at a production database.


### PostgreSQL HTTP rate-limit integration test

The server integration suite also exercises the HTTP fixed-window limiter with two independent PostgreSQL pools issuing concurrent requests against the same hashed bucket. It verifies that the configured allowance is enforced globally, rejected requests do not increment the stored counter, retry-after values are positive, and separate hashes receive separate budgets. It uses the same isolated-schema setup and `COLLABORATION_TEST_DATABASE_URL` command above.
