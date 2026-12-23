# Outbox lease-fencing rolling-deployment compatibility

Date: 2026-12-23
Branch: `prep/marketplace-package-fixes`

## Scope

Compared the current lease-fenced implementation with the immediately preceding implementation at commit `3df4bf95ef0994ad882502d153b1285f7b9b445a`, before migration 016 and the `lease_token` contract.

This is a source-level compatibility review. No database, worker, deployment, or live environment was changed.

## Verified code differences

### Previous worker contract

The pre-fencing `PostgresOutboxRepository`:

- claimed rows by writing `locked_by` and `locked_until`;
- returned no lease token;
- acknowledged by matching `event_id`, `locked_by`, and an unexpired `locked_until`;
- retried by matching the same fields;
- cleared `locked_by` and `locked_until` on ACK/retry;
- did not know about or clear `lease_token`.

### Current worker contract

The current implementation:

- generates a fresh UUID v4 token for every claim request;
- writes and returns `lease_token` with the claimed rows;
- requires exact token equality in both ACK and retry, in addition to worker identity and unexpired lease;
- clears the token on ACK, retry, and dead-letter replay.

### Migration

Migration `016_outbox_lease_fencing.sql` adds a nullable UUID column. It is additive: old SQL statements that do not mention this column remain syntactically compatible, and existing rows need not be backfilled before the new code starts.

### Startup ordering

Both inspected startup paths run migrations before constructing/using the outbox repository:

- Gateway: `apps/server/src/runtime.js` awaits `runMigrations(pool)` before constructing `PostgresOutboxRepository`.
- Scheduled worker: `apps/server/src/outbox-dispatch.js` awaits the injected migration runner before constructing `PostgresOutboxRepository`.

The migration runner serializes migration execution with a PostgreSQL advisory transaction lock and verifies stored checksums.

## Mixed-version assessment

The schema change is backward-compatible at the SQL/schema level, but the lease protocol is not fully equivalent across versions.

An old worker does not enforce the token. Its finalization remains protected by `workerId` and lease expiry. In the inspected runtime, gateway workers receive a per-runtime random worker ID and scheduled invocations use an execution-specific ID (or a random UUID fallback). Distinct worker IDs prevent an old worker from finalizing a lease claimed by a different worker identity.

However, if an old in-flight operation and a renewed lease reuse the same `workerId`, old code can still match the renewed row while its lease is valid because it ignores `lease_token`. The new token closes precisely this same-worker stale-operation gap, but only when all active finalizers use the new code.

Old code can also leave a stale token value on a row because its ACK/retry/replay SQL does not clear the new column. This does not by itself prevent a later new claim: the new claim overwrites the token, and the new finalizer checks the newly issued value. It is nevertheless another reason not to treat mixed-version operation as a fully supported steady state.

**Conclusion:** migration 016 is additive and permits schema-first rollout, but a mixed old/new worker fleet should be treated as a temporary, controlled transition—not as a verified safe operating mode. The strongest guarantee is obtained after all old workers have stopped and all active old leases have expired or been drained.

## Recommended rollout procedure

1. Disable scheduled outbox dispatch triggers and stop admitting new old-version dispatch work.
2. Gracefully drain and stop every old gateway and scheduled worker. Confirm no old process or invocation remains active.
3. Allow any abandoned old lease to expire; inspect outstanding `locked_until` values before enabling the new fleet.
4. Apply migration 016 through the normal migration runner (or the approved migration job). Confirm `collaboration_schema_migrations` records it and that `lease_token` exists.
5. Deploy the new gateway and scheduled worker versions.
6. Verify every active worker is running the token-aware implementation; confirm new claims carry UUID v4 tokens and ACK/retry use token predicates.
7. Re-enable scheduled dispatch and monitor claim, publish, retry, lease-lost, and dead-letter outcomes.

Do not roll an old worker binary back into active dispatch after the new protocol is enabled unless the rollback plan explicitly drains new workers and accepts the weaker worker-ID-only fencing semantics. Prefer rolling forward with a corrected new build.

## Release gates still outstanding

- No live PostgreSQL schema migration was applied or verified.
- No old/new mixed-worker integration test was executed.
- No process-drain, in-flight lease expiry, or same-worker stale-finalizer test was run against PostgreSQL.
- Automated tests remain written but not executed while CI/build resources are unavailable.
- No build, VSIX, deployment, release, PR merge, or change to `main` was performed.

## Source references

- Previous implementation: `packages/persistence/src/outbox-repository.js` at `3df4bf95ef0994ad882502d153b1285f7b9b445a`.
- Current implementation: `packages/persistence/src/outbox-repository.js`.
- Schema change: `packages/persistence/migrations/016_outbox_lease_fencing.sql`.
- Gateway migration ordering: `apps/server/src/runtime.js`.
- Scheduled worker migration ordering: `apps/server/src/outbox-dispatch.js`.
- Migration runner: `packages/persistence/src/migrate.js`.
