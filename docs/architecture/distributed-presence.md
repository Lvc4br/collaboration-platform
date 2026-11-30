# Distributed presence architecture

## Status

Design proposal for the PostgreSQL-backed multi-gateway milestone. This document does not claim that distributed presence is implemented. The current realtime presence and document awareness maps are process-local.

## Goals

- Make session participant presence consistent across gateway instances.
- Preserve one logical participant when the same participant has multiple WebSocket connections.
- Recover automatically after a gateway process crashes.
- Prevent one gateway from deleting or renewing another gateway's leases.
- Keep the first deployment topology PostgreSQL-only; do not introduce Redis as a prerequisite.
- Keep document updates and ephemeral awareness as separate concerns.

## Data model

Add migration `004_presence_leases.sql` with a table conceptually shaped as:

- `gateway_id UUID`: stable for the lifetime of one gateway process, regenerated on restart.
- `session_id TEXT`, `participant_id TEXT`: logical presence identity.
- `display_name TEXT`, `role TEXT`: last authorized participant metadata.
- `connection_count INTEGER`: number of active local sockets for this participant on this gateway; must be positive.
- `lease_expires_at TIMESTAMPTZ`: server-side expiry, renewed by heartbeat.
- `updated_at TIMESTAMPTZ`: last successful renewal.

Use a primary key on `(gateway_id, session_id, participant_id)`, a cleanup index on `lease_expires_at`, and a lookup index on `(session_id, participant_id)`. Foreign keys should follow the existing session/participant lifecycle only if cascading cleanup semantics remain correct for closed sessions.

A lease represents one participant's aggregate presence on one gateway, not one row per socket. This avoids unbounded rows while preserving multi-tab counts.

## Ownership and fencing

Every gateway process generates a cryptographically random UUID at startup. All upsert, heartbeat, and delete operations include that exact `gateway_id`. A gateway may only renew or delete its own rows.

A restarted process must use a new gateway ID. It must never reuse the prior process ID, so a stale process cannot accidentally renew a newer process's lease. Database time (`NOW()`) is authoritative for lease expiry; do not compare gateway wall clocks.

## Lifecycle

1. After WebSocket authentication and current participant authorization, increment the local connection count.
2. Upsert the gateway's aggregate lease in PostgreSQL with a bounded TTL (initial proposal: 90 seconds).
3. Publish a compact `pg_notify` event in the same transaction as the lease change. Payload contains only session/participant identifiers and event kind.
4. Every gateway maintains a dedicated LISTEN subscription and rebuilds affected session presence from active leases when it receives a notification. Notifications are hints, not the source of truth.
5. Renew leases periodically (initial proposal: every 30 seconds), using database time.
6. On socket close, decrement the local count. Delete the gateway lease only when its local count reaches zero; otherwise update the aggregate count.
7. On gateway shutdown, delete all leases for its own gateway ID and await completion.
8. If a gateway crashes, its rows expire. A periodic bounded cleanup job deletes expired rows and publishes invalidation events.

## Reconciliation and correctness

- Never broadcast a local-only join/leave as globally authoritative before the corresponding lease transaction commits.
- Rebuild a session's online participant set from unexpired leases, grouping by participant ID. If the same participant has leases on multiple gateways, expose one participant with aggregated connection count.
- Deduplicate notifications by re-reading current lease state; do not trust event order.
- A lost notification must not permanently diverge presence. Reconcile active sessions periodically and on listener reconnect.
- Permission changes must refresh role/display metadata from the session repository before broadcasting.
- Session closure and participant removal must invalidate leases. Foreign-key cascades can be used only if they do not create inconsistent notification behavior; otherwise explicitly delete and notify in the same transaction.
- Presence data is ephemeral. It must never be used as the authorization source; each message continues to revalidate the access token and participant status.

## Document awareness

Yjs awareness is higher-frequency and more volatile than participant presence. The first implementation should distribute awareness separately from durable document state, with strict payload limits and rate limits. A gateway should expire remote awareness entries when their owning lease expires or the gateway disconnects. Do not persist full awareness payloads in PostgreSQL.

## Failure handling

- Database write failure: do not announce a join/leave as committed; close or reject the affected socket with a retryable service error.
- Listener disconnect: mark the gateway's realtime fan-out unhealthy, close active sockets or otherwise force resynchronization, reconnect with bounded backoff, then reconcile all active sessions before serving new realtime traffic.
- Lease renewal failure: do not extend local presence indefinitely. Mark the lease unhealthy and force clients to reconnect if ownership cannot be re-established.
- Expired lease: remove the participant from the aggregated session snapshot and clear awareness owned by that gateway.

## Initial operational defaults

| Setting | Initial value |
| --- | ---: |
| Lease TTL | 90 seconds |
| Heartbeat | 30 seconds |
| Reconciliation interval | 60 seconds |
| Expiry cleanup interval | 30 seconds |
| Maximum cleanup batch | 500 rows |
| Gateway ID | Random UUID per process |

All values should be configurable with strict bounds and documented in the self-hosted deployment guide.

## Test matrix

- Two gateway instances, same session, different participants: both snapshots converge.
- Same participant, multiple sockets on one gateway: one participant entry, correct aggregate count.
- Same participant connected to two gateways: one participant entry, correct cross-gateway aggregate.
- One socket closes while another remains: no global leave event.
- Last socket closes: one global leave event.
- Gateway process crashes: lease expires and participant is removed.
- Gateway restarts: new gateway ID cannot renew/delete old process leases.
- Concurrent heartbeat and final disconnect: no resurrected lease.
- Notification loss/reordering: reconciliation converges to database state.
- Permission change and participant removal: stale role/identity is not retained.
- Closed session: all associated leases disappear.
- Listener disconnect/reconnect: active sessions reconcile before normal realtime service resumes.

## Delivery sequence

1. Harden PostgreSQL LISTEN lifecycle and expose readiness/health.
2. Add migration and repository operations for lease upsert, heartbeat, release, listing, expiry cleanup, and session invalidation.
3. Integrate per-gateway lease aggregation into authenticated socket open/close.
4. Add cross-gateway session snapshot and join/leave fan-out.
5. Add remote document-awareness fan-out with expiry.
6. Add two-instance PostgreSQL integration tests and failure/restart tests.

The implementation must not be marked complete until the two-instance and crash-recovery tests pass in CI.
