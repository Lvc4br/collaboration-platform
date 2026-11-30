# Distributed presence lease model

## Scope of this milestone

This document defines the PostgreSQL persistence contract for distributed
presence. The migration and repositories in this milestone provide durable
per-connection leases. Realtime gateway integration, event subscription,
heartbeat scheduling, and cross-gateway snapshots are separate follow-up work;
the current gateway presence map remains process-local until that integration
is complete.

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

The composite foreign key (session_id, participant_id) references the
canonical session participant. Removing a participant or closing/deleting a
session cascades its leases. Presence snapshots join against
session_participants so current display names and roles are used instead of
stale metadata from a previously connected socket.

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
