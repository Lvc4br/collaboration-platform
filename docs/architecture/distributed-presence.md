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

## Remaining scope

Presence join/leave and active participant counts are distributed. Ephemeral
presence.update payloads remain gateway-local. Yjs cursor/selection awareness is
shared through short-lived per-connection leases and notification events, not
written to the durable document journal. PostgreSQL advisory locks serialize
connection admissions against lease heartbeats, enforcing session and global
caps across gateways; local pre-upgrade caps remain an early rejection layer.


## Cluster-wide connection admission

Each successful WebSocket admission creates one presence lease inside a PostgreSQL
transaction. Before inserting, the repository acquires a transaction-scoped
exclusive advisory lock and counts non-expired leases for both the requested
session and the whole deployment. If either configured limit is reached, the
transaction is rolled back and the gateway closes the socket with code 1013.

Lease heartbeats acquire the corresponding shared advisory lock before renewal.
This allows heartbeats from different gateways to proceed concurrently while
preventing a renewal from racing an admission count. Expired leases are never
revived; the query uses the wall clock rather than transaction-start time.

The existing per-gateway upgrade checks remain in place as a fast rejection
layer. PostgreSQL is authoritative for the cluster-wide session and deployment
limits. All gateway instances sharing the same database/schema must use the same
limit configuration. The exclusive admission lock intentionally serializes new connections;
it does not serialize document traffic or ordinary presence reads.
