# @collaboration-platform/persistence

Persistence boundary for collaboration sessions.

## Adapters

- `InMemorySessionRepository`: deterministic development/test adapter.
- `PostgresSessionRepository`, `PostgresDocumentRepository`, and `PostgresPresenceRepository`: adapters for an injected node-postgres compatible pool.

The package intentionally does not install or construct a PostgreSQL driver. The application owns connection configuration, TLS, pool sizing, secrets, and lifecycle.

## PostgreSQL setup

The server migration runner applies all numbered SQL migrations (currently `001`–`006`) before opening the HTTP listener. Inject the same configured `pg.Pool` into the session, document, and presence repositories:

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

Migration `004_presence_leases.sql` creates per-connection presence leases scoped by gateway, session, and participant. Migration `005_presence_delete_notifications.sql` notifies gateways about cascaded presence removals. Migration `006_document_awareness_leases.sql` adds ephemeral per-connection document cursor/selection state and cascade notifications. Migration `007_presence_activity_state.sql` stores per-connection active/idle/focused state and an optional editor cursor. Each WebSocket connection receives its own
UUID lease; this prevents a delayed close event from accidentally removing a
newer connection for the same participant.

`PostgresPresenceRepository` and `InMemoryPresenceRepository` implement:

- `joinPresence({ gatewayId, connectionId, sessionId, participantId, displayName, role, leaseMs })`
- `leavePresence({ gatewayId, connectionId })`
- `heartbeat({ gatewayId, connectionIds, leaseMs })`
- `listActive({ sessionId })`
- `setPresenceState({ gatewayId, connectionId, sessionId, participantId, state })`
- `expireLeases({ limit })` — removes at most 500 expired leases by default, with a configurable maximum of 5,000.
- `removeGateway({ gatewayId })`

The default lease duration is 90 seconds and is bounded between 10 seconds and
10 minutes. A gateway should refresh active leases at min(30 seconds, one-third
of the TTL), expire abandoned leases periodically, and remove its own leases
during graceful shutdown. The database foreign keys cascade lease cleanup when a session or
participant is deleted. Join, leave, activity-state changes, expiry, and gateway cleanup publish
session/participant identifiers on `collaboration_presence_events` in the
same transaction as the lease mutation. Active snapshots aggregate connection
counts and select the latest activity state across all live connections for a
participant. The realtime gateway consumes these events to synchronize room
snapshots and `presence.update` messages across instances.


Document awareness persistence is ephemeral and tied to a live presence lease:

- `setAwareness({ gatewayId, connectionId, sessionId, participantId, documentId, state })`
- `removeAwareness({ gatewayId, connectionId, documentId })`
- `listAwareness({ sessionId, documentId })`

Awareness state is limited to 4 KiB, stored as JSONB, and is not part of the
durable document journal. It is deleted when its exact connection closes or
when the parent presence lease expires, leaves, or is removed. The repository
subscribes to both presence and awareness notification channels; the realtime
gateway distributes awareness updates and removals across active document
subscribers without persisting them in the durable document journal.
