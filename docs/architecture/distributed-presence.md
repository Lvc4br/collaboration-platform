# Distributed presence lease model

## Scope of this milestone

This document defines the PostgreSQL persistence and realtime
integration contract for distributed presence. Each admitted WebSocket owns
a durable per-connection lease. Gateways subscribe to presence notifications,
build snapshots from the authoritative lease table, and broadcast participant
join/leave transitions to their local session rooms.

## Lease identity

A lease represents exactly one authenticated WebSocket connection and is
identified by (gateway_id, connection_id). It also stores the owning
session_id and participant_id, plus a bounded expiry timestamp.

A participant may therefore have multiple simultaneous leases on one gateway
and across several gateways. A session snapshot aggregates unexpired leases by
participant and reports the number of active connections.

Per-connection rows are intentional. A counter stored on a gateway/participant
row would allow a delayed close callback from an old socket to decrement a
new socket's count after a reconnect. A unique connection lease makes leave
idempotent and isolates that race.

## Lease lifecycle

- **Join:** insert a new lease with a 90-second default TTL. The repository
  publishes a compact session/participant event in the same transaction.
- **Heartbeat:** refresh only leases that have not already expired. The
  recommended gateway cadence is every 30 seconds.
- **Leave:** delete only the exact gateway/connection pair. Publish an event
  only when a row was actually removed.
- **Expiry:** delete all leases whose expiry has passed and publish one event
  per affected session/participant pair.
- **Gateway shutdown:** delete all leases owned by that gateway and publish
  events for affected participants.
- **Crash recovery:** leases left by a crashed gateway disappear after their
  TTL. Other gateways periodically expire old rows.

The lease TTL is configurable between 10 seconds and 10 minutes. A heartbeat
must never revive an already-expired lease; the corresponding socket must
re-authenticate and establish a new lease.

## Authorization and data integrity

Migration 005 adds a statement-level delete trigger for the presence lease table.

The composite foreign key (session_id, participant_id) references the
canonical session participant. Removing a participant or closing/deleting a
session cascades its leases. A statement-level delete trigger publishes one
notification per affected session/participant pair, including cascaded
deletions, so other gateways do not retain an online participant after an
owner removes them. Presence snapshots join against session_participants so
current display names and roles are used instead of stale metadata from a
previously connected socket.

The lease table is not an authorization source. Every WebSocket operation
continues to revalidate the access token and participant membership against
the session repository. Lease rows represent liveness only.

## Event delivery

Mutations publish only sessionId and participantId to
collaboration_presence_events; no tokens or document data are included.
Notifications are emitted in the same transaction as the mutation, so a
consumer cannot observe an event for a rolled-back lease change. Consumers
must query the authoritative active lease set rather than treating a
notification as a complete presence snapshot.

PostgreSQL NOTIFY is a wake-up signal, not a durable event log. Consumers
must rebuild snapshots from the lease table after reconnecting. Lease expiry
is the recovery mechanism for gateway crashes and missed leave events.


## Realtime gateway integration

In PostgreSQL mode, each gateway uses a unique UUID and registers a lease for
every authenticated WebSocket. Session snapshots aggregate active leases from
all gateways. A participant joining or leaving on another gateway causes the
local gateway to re-read the active lease set and broadcast only an actual
online/offline transition; opening a second connection for an already-online
participant does not create a duplicate join event.

The gateway refreshes only the exact connection IDs for its currently admitted
sockets at min(30 seconds, one-third of the configured TTL). Abandoned leases are never renewed merely because
they still belong to the same gateway. A socket whose lease is no longer
renewable is terminated and must reconnect. Expired leases are cleaned during
startup and heartbeat processing. Graceful shutdown removes every lease owned
by the gateway before its listener and database pool are closed.

The PostgreSQL presence event subscription shares the resilient notification
listener implementation with document fan-out. If the presence event stream
disconnects, the gateway rejects new upgrades with HTTP 503 and terminates
existing sockets rather than serving stale online state. After reconnection,
new clients rebuild their snapshots from PostgreSQL.

The in-memory adapter implements the same lease and notification contract for
multi-gateway tests, but it is not shared between separate production
processes. Cross-gateway presence requires PostgreSQL mode.

## Live participant permission changes

After the session repository commits an owner-authorized role change, the HTTP
composition root publishes a compact `permission.changed` wake-up event on the
existing `collaboration_presence_events` channel. Each gateway re-reads the
authoritative active participant snapshot; notification payloads are not treated
as a source of role data. The gateway compares the role with its last snapshot
and broadcasts a validated `permission.changed` protocol envelope to local
session sockets. The same listener and recovery behavior used for presence is
therefore reused without adding another dedicated PostgreSQL connection.

Connected VS Code clients update the Participants view and their own local
read/write mode when their role changes. The server independently revalidates
participant membership and role on every realtime operation, so the notification
is a UI synchronization signal rather than an authorization grant.

## Distributed activity state

Migration 007 adds one ephemeral activity row per presence connection. Each
row stores `active`, `idle`, or `focused`, an optional validated editor
cursor, and an update timestamp. The row has a composite foreign key to its
exact presence lease, so leave, expiry, participant deletion, and gateway
cleanup cascade activity state automatically.

`presence.update` writes through `setActivity` before the gateway publishes
anything. The repository checks that the exact connection lease is still
active, then commits the activity mutation and a compact presence notification
in one transaction. Every gateway responds by re-reading `listActive`; it
does not trust notification payloads as snapshots. Active participant
snapshots aggregate connection counts and choose the most recently updated
activity across a participant's live connections. If that connection leaves,
another active connection becomes the source; if none has activity, the
participant returns to the default `active` state.

Presence snapshot reads are serialized per session so overlapping join, leave,
and activity notifications cannot apply stale query results out of order.
Activity state remains ephemeral and separate from Yjs document awareness,
which is handled by migration 006 and the awareness notification stream.

## Remaining scope

Migration 008 adds fixed-minute participant rate-limit buckets keyed by
session, participant, and event type. A single PostgreSQL upsert atomically
consumes the shared budget, so opening additional sockets or connecting to
another gateway does not multiply the allowance. Presence, document operations,
and chunked-transfer traffic use their own event buckets. Each gateway retains
its local per-socket limiter as an earlier backstop; expired database buckets
are pruned in bounded batches.

## Cluster-wide connection admission

The gateway retains its per-process pending-upgrade and room-size checks as
early rejection layers. In PostgreSQL mode, every admitted WebSocket must also
acquire a durable presence lease through the shared connection-admission
transaction.

Before inserting a lease, PostgreSQL obtains a transaction-scoped exclusive
advisory lock and counts all unexpired leases, both globally and for the target
session. The repository rejects the admission when either configured cap would
be exceeded. The lock serializes concurrent admissions across processes, so
two gateways cannot both observe the same remaining capacity and over-admit.

Heartbeat renewals take the matching shared advisory lock. This coordinates
renewal with admission counting: an expired lease is never revived, and a
heartbeat cannot race a new admission count in a way that temporarily hides an
active connection. Lease expiry and graceful gateway cleanup release capacity
without requiring a separate counter reconciliation process.

The defaults are 32 simultaneous connections per session and 500 total
connections across the deployment. Configure
`COLLABORATION_MAX_CONNECTIONS_PER_SESSION` (1–1,000) and
`COLLABORATION_MAX_TOTAL_CONNECTIONS` (1–5,000). All gateway instances in one deployment must use identical values for both
caps; the database serializes admission but does not choose deployment policy.
In-memory mode enforces the same semantics only among gateways sharing one
repository object; cluster-wide admission requires PostgreSQL mode.

Migration 008 adds fixed UTC-minute participant rate-limit buckets. A single
atomic upsert consumes the budget for a session, participant, and event type,
so additional sockets or gateways do not multiply the allowance. Local
per-socket limits remain an earlier backstop. Expired buckets are pruned in
bounded batches.

Broader abuse/load testing, multi-region admission, and operational capacity
monitoring remain open.
