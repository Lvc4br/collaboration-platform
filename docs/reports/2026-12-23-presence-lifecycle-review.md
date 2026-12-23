# Presence lease lifecycle review — 2026-12-23

## Scope

This review covers gateway-scoped presence leases, heartbeat renewal, expiry, activity state, document awareness, and gateway cleanup in the PostgreSQL and in-memory presence repositories.

## Verified implementation

- PostgreSQL `joinPresence` revalidates that the session is active and the participant still exists with the expected display name and role inside the admission transaction.
- Admission and gateway removal use the exclusive transaction advisory lock `741923612`. Heartbeat uses the matching shared advisory lock, so gateway removal cannot race a lease admission or heartbeat renewal.
- Heartbeat updates only leases that are still unexpired; it cannot resurrect an expired lease.
- Lease duration validation is bounded to 10 seconds–10 minutes. The realtime heartbeat cadence is `min(HEARTBEAT_INTERVAL_MS, max(1 second, floor(leaseMs / 3)))`, leaving renewal margin rather than waiting until lease expiry.
- Each presence heartbeat also runs one bounded `expireLeases` batch (default 500); repeated heartbeat cycles continue cleanup if the backlog exceeds one batch.
- Expiry deletes a bounded batch ordered by expiry and stable identifiers, using `FOR UPDATE SKIP LOCKED` to avoid waiting on rows another transaction already owns.
- Presence reads filter out expired leases even if bounded cleanup has not removed every expired row yet.
- Activity and document awareness are tied to the gateway/connection lease. In-memory gateway removal explicitly deletes that connection's activity and awareness and publishes awareness changes; PostgreSQL lease removal relies on the schema's dependent-row cleanup and transactional notification behavior.
- Gateway admission is serialized with `gatewayCleanupPromise` in the realtime gateway. Shutdown waits for connection tasks before its final `removeGateway` operation.

## Regression coverage added

Added `in-memory gateway removal clears only that gateway activity and awareness leases` to `packages/persistence/test/presence-repository.test.mjs`.

The test creates two connections for the same participant on different gateways, gives each a distinct activity state and awareness cursor, removes one gateway, and checks that:
- only the removed gateway's connection disappears;
- the surviving gateway's activity and awareness remain visible;
- removing the remaining gateway clears the final presence and awareness state.

## Validation status

- Source review and test authoring completed.
- The new test was committed but **not executed**.
- No PostgreSQL integration environment, build, GitHub Actions run, VSIX packaging, deployment, release, merge, or `main` change was performed.

## Remaining risks and next work

- Validate PostgreSQL cascade/trigger behavior against the actual migration chain and a real PostgreSQL instance; repository-level mocks cannot prove database FK and trigger semantics.
- Add deterministic concurrency integration tests for admission vs gateway removal and heartbeat vs gateway removal using two independent database connections.
- Confirm the configured lease duration and heartbeat cadence preserve a safe renewal margin under expected event-loop pauses and database latency.
- Review bounded expiry scheduling and operational visibility when the number of expired leases exceeds one cleanup batch.
- Define safe query cancellation and shutdown deadlines without releasing the shared pool while transactions are still active.
