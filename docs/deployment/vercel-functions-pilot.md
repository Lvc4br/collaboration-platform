# Vercel Functions pilot — architecture gate

**Status:** Vercel runtime adapter, optional Upstash Streams gateway integration, transactional outbox dispatch hooks, and protected dispatch endpoint implemented in branch; deployment blocked pending credentials, database provisioning, and platform acceptance  
**Target:** a low-cost, single-team TCC pilot using the existing VS Code extension  
**Base:** `release/tcc-pilot-0.2.0`  
**Decision:** Vercel is a viable candidate for the HTTP and WebSocket entry point, but the current server must not be deployed unchanged. The Vercel pilot remains blocked until the runtime adapter, cross-instance terminal behavior, and PostgreSQL listener topology are implemented and tested.

## Why Vercel is worth evaluating

Vercel announced general availability of WebSocket support in Vercel Functions on 20 October 2026. Its documented Node.js example uses an ordinary `http.Server` and the `ws` package, both already used by this repository.

References:

- [Vercel: WebSocket support is generally available](https://vercel.com/changelog/websocket-support-is-now-generally-available)
- [Vercel: WebSocket support public beta and Node.js example](https://vercel.com/changelog/websocket-support-is-now-in-public-beta)
- [Vercel Functions limits](https://vercel.com/docs/functions/limitations)
- [Vercel Marketplace storage](https://vercel.com/docs/marketplace-storage)

The Vercel Hobby team is available to the owner, but the collaboration-platform repository is not currently among the linked projects. The current linked projects are unrelated repositories. No Vercel project, deployment, database, or billing resource was created by this investigation.

## Current server shape

The current entrypoint is `apps/server/src/main.js`. It:

1. Reads process environment configuration and validates limits.
2. Creates one PostgreSQL `Pool` per server process.
3. Runs SQL migrations before accepting traffic.
4. Creates the HTTP server through `createCollaborationServer()`.
5. Attaches the `ws` realtime gateway through `attachRealtime()`.
6. Awaits `realtime.ready` so PostgreSQL document and presence listeners are established before listening.
7. Calls `server.listen()` and handles SIGINT/SIGTERM shutdown.

This is a long-running process bootstrap, not a Vercel Function entrypoint. The reusable asynchronous factory now lives in `apps/server/src/runtime.js`; the self-hosted `main.js` uses it and retains listener binding and graceful shutdown. The initial Vercel adapter now lives in `api/[...path].js`, exports the initialized HTTP server, and `vercel.json` rewrites public application paths through the catch-all Function. The adapter strips only the internal `/api` prefix before existing HTTP and WebSocket handlers process the request. This routing assumption still requires validation in a real Vercel Preview Deployment.

## Blocking compatibility risks

### 1. WebSocket lifetime and reconnect

Vercel documents that WebSocket connections are pinned to the Function instance and are subject to Function duration limits. On Hobby, the documented maximum duration is 300 seconds. Every connection must therefore be expected to close and reconnect; the extension's reconnect and document reconciliation behavior must be tested against real Vercel closures, not assumed from unit tests.

### 2. Connections are not a stable gateway affinity mechanism

Vercel documents that later connections are not guaranteed to land on the same Function instance. This is incompatible with the current shared-terminal pilot's explicit limitation: terminal relay only works when participants are connected through the same realtime gateway. PostgreSQL document/presence fan-out does not currently make terminal input/output cross-gateway.

**Pilot gate:** the Vercel entrypoint hard-codes `COLLABORATION_TERMINAL_ENABLED=false`. The realtime gateway rejects terminal events with `TERMINAL_DISABLED`; a test verifies the disabled mode while ordinary realtime health remains available. Self-hosted deployments retain the existing default (`true`) unless explicitly disabled. Do not re-enable terminal on Vercel until cross-instance relay is implemented and tested.

### 3. PostgreSQL listener topology

The current server creates one `pg.Pool` per process, defaults `DATABASE_POOL_MAX=10`, and uses dedicated PostgreSQL notification listeners for document and presence streams. Vercel can run multiple function instances; each instance can create its own pool and listener connections. A naïve deployment can exhaust the database connection budget.

Before selecting a provider and connection string, prove that the chosen PostgreSQL service supports the repository's long-lived `LISTEN/NOTIFY` connections on the selected endpoint. A transaction-mode pooler must not be assumed to support session-pinned listeners. Set and test a conservative per-instance pool size, account for maximum concurrent function instances, and test listener reconnect behavior under function termination.

**Neon-specific finding (documentation checked 6 December 2026):** Neon requires a direct, non-pooled connection for `LISTEN/NOTIFY`; its PgBouncer transaction pooler does not support session-scoped `LISTEN`. Neon's Free plan compute suspends after five minutes of inactivity and terminates listeners; notifications sent while no listener is connected are not replayed. The repository's listener reconnect path and authoritative-state reconciliation may recover state after reconnect, but that is not equivalent to durable event delivery and must be tested. A continuously available Neon listener would require disabling scale-to-zero, which Neon documents as a paid-plan capability. Do not assume Neon Free is suitable for dependable realtime or enable a paid compute without explicit approval. [Neon: pooling modes](https://neon.com/faqs/enable-disable-connection-pooling-neon) · [Neon: LISTEN/NOTIFY](https://neon.com/guides/pub-sub-listen-notify).

**Repository recovery-path inspection (6 December 2026):** the PostgreSQL listener invokes `onReconnect` after re-establishing all subscribed channels. On listener loss, the realtime gateway marks the event stream unhealthy, terminates its connected WebSocket clients, destroys cached in-memory Yjs documents, clears document/presence caches, and removes its gateway leases. On document-listener recovery it re-enables document events; on presence-listener recovery it first expires stale leases. A newly connected client then loads the authoritative document snapshot and update journal from PostgreSQL. This is a deliberate fail-closed/rebuild strategy, not replay of missed notifications. The extension's reconnect behavior and the complete sequence still need end-to-end validation against actual Vercel/Neon suspension.

**Per-instance connection amplification:** each runtime currently creates one pool used by both repositories and both notification subscriptions. Two connections from that pool remain occupied by the document and presence `LISTEN` clients; with the Vercel pilot's `DATABASE_POOL_MAX=3`, only one pooled connection remains for application queries in each warm Function instance. Every additional Function instance creates another pair of long-lived listener connections. Therefore the current pool cap is a conservative per-instance bound, not a global database connection bound; scale-out can multiply direct connections and exhaust a provider's limit. The pilot must measure instance count and database connections under concurrent WebSocket clients, and may need a shared pub/sub service or a separately reviewed listener architecture before broader use.

### 4. Function lifecycle and initialization

The Vercel entrypoint must not call `listen()` itself. It must export the HTTP server in the way Vercel's WebSocket Functions documentation specifies. Initialization must complete before the first request is served, and failures must fail closed. The implementation must be checked against Vercel's actual Node.js runtime and deployment build, not only a local mock.

### 5. Host-approved terminal security

The shared terminal executes commands on the host with the host OS user's permissions; the workspace is not a sandbox. It must remain opt-in and unavailable in the Vercel pilot until cross-instance relay and feature gating are complete. This investigation does not authorize weakening the local host consent model.

## Cross-instance event transport evaluation

Research checked 6 December 2026. These services are candidates only; none has been provisioned or connected to this repository.

| Candidate | Useful properties | Important limitation | Current assessment |
|---|---|---|---|
| PostgreSQL `LISTEN/NOTIFY` (current) | Minimal extra infrastructure; durable document state remains in PostgreSQL | Requires a direct session connection per listener and scales connection count with Function instances; Neon Free can suspend and drop listeners | Keep as baseline for self-hosting, not yet accepted for Vercel scale-out |
| Upstash Redis Pub/Sub | Marketplace integration; REST API is designed for serverless access | Pub/Sub has no message history and is at-most-once; REST access does not turn it into a durable event log | Not a reliability improvement over the current notification channel by itself |
| Upstash Redis Streams | Persisted event log; REST API supports Streams commands including non-blocking reads | REST API does not support blocking `XREAD`/`XREADGROUP`; gateways would need polling, independent cursors, retention/trim rules, duplicate handling, and reconciliation. Polling adds command and latency costs | Strongest candidate if durable per-gateway replay is required, but needs a measured prototype |
| Supabase Realtime Broadcast | Managed WebSocket fan-out; REST publishing; database-origin Broadcast replay retained for 72 hours | Free plan currently lists 200 concurrent connections and 2 million messages/month. Each subscribed server process consumes a connection and is counted as a recipient. Replay applies only to Broadcast messages created from the database, with at most 25 messages per replay request | Best managed push/fan-out experiment, but not a drop-in durable queue and adds a second provider |

References: [Vercel Marketplace storage](https://vercel.com/docs/marketplace-storage), [Upstash REST API support matrix](https://upstash.com/docs/redis/features/restapi), [Upstash Redis pricing](https://upstash.com/pricing/redis), [Redis Pub/Sub delivery semantics](https://redis.io/docs/latest/develop/pubsub/), [Redis Streams](https://redis.io/docs/latest/develop/data-types/stream/), [Supabase Realtime limits](https://supabase.com/docs/guides/realtime/limits), [Supabase Realtime pricing](https://supabase.com/docs/guides/realtime/pricing), [Supabase Broadcast and replay](https://supabase.com/docs/guides/realtime/broadcast).

### Transactional outbox foundation

The durable-outbox foundation now includes atomic document event writes and a leased batch dispatcher:

- Migration `011_event_outbox.sql` creates `collaboration_event_outbox`, with stable unique event IDs, event type, aggregate key/sequence, JSON payload, retry scheduling, lease owner/expiry, attempt count, dead-letter timestamp, and a partial index for eligible pending rows.
- Migration `014_outbox_dead_letter_audit.sql` creates the transactional operator audit trail for replay actions; it records the event reference, self-declared operator label, reason, and prior attempt count without copying event payloads.
- `PostgresDocumentRepository.appendUpdate()` inserts the document journal row, idempotency receipt, and `document.updated` outbox row in the same PostgreSQL transaction. A failure in any insert rolls back all three.
- The event ID is deterministic from session, document, and update IDs, so retries cannot create a second logical event. The existing `pg_notify` remains only a best-effort wake-up hint; the outbox row is the durable record.
- Tests assert the outbox insert and document update occur before the same transaction's COMMIT, verify SQL lease claiming uses `FOR UPDATE SKIP LOCKED`, and cover acknowledgement, retry, dead-letter, and dispatch outcomes.
- `PostgresOutboxRepository` claims batches atomically with `FOR UPDATE SKIP LOCKED`, assigns a worker lease, increments attempts, and permits acknowledgement/retry only while the lease is both owned by that worker and unexpired. An expired worker cannot acknowledge or reschedule an event; another worker can reclaim it after expiry. Events exceeding the attempt limit are dead-lettered.
- `dispatchOutboxBatch()` publishes claimed events to the transport and acknowledges successful publication. Delivery is intentionally at-least-once: a crash after transport publication but before acknowledgement can cause a duplicate after lease expiry, so consumers must deduplicate by stable `eventId`. A dead-lettered aggregate head remains unpublished and blocks later events for that aggregate to preserve sequence; operators must not manually skip it without an explicit repair decision. The server exposes protected `GET /internal/outbox/dead-letters?limit=50` and `POST /internal/outbox/dead-letters/:eventId/replay` operations under the existing `COLLABORATION_OUTBOX_DISPATCH_SECRET`. Replay requires JSON `operatorLabel` and `reason`, and writes `collaboration_event_outbox_audit` in the same transaction that clears dead-letter state and resets attempts. Listing omits payloads. The `operatorLabel` is self-declared, not verified identity; the shared bearer secret authenticates possession of the shared operator credential only. Keep this secret private and use only trusted operator tooling; per-operator identity, secret rotation, integration testing, and security acceptance remain production gates.
- Event and aggregate identifiers are deterministic SHA-256-derived safe IDs, avoiding transport identifier length limits even when source IDs are long.
- Aggregate sequence follows PostgreSQL's document journal sequence. It is monotonic, not gapless: PostgreSQL sequence values consumed by a transaction remain consumed after rollback.

Document update, snapshot-transfer, compaction, presence join/leave/expiry/gateway-removal, and participant role-change mutations emit outbox events atomically with their PostgreSQL state changes. Presence event sequences are allocated transactionally per participant aggregate. Heartbeats, cursor/activity updates, and awareness remain ephemeral and are deliberately excluded from the durable outbox to avoid turning high-frequency state into unbounded queue traffic. A real PostgreSQL integration test covers migrations 011 and 012, atomic rollback when outbox insertion fails, concurrent claims, lease expiry/reclamation, stale-owner rejection, scheduled retry, dead-lettering, document snapshot/compaction events, and presence join/leave/expiry/gateway-removal events. CI run [#525 / 47834458625](https://github.com/Lvc4br/collaboration-platform/actions/runs/47834458625) passed on commit `9122e97da574c852db07442512dd747e310971cc`, including the full foundation suite, PostgreSQL persistence checks, and Windows extension validation. VSIX packaging also passed for those changes. Worker IDs must be unique per worker process. The dispatcher remains a bounded batch primitive rather than a continuously running worker. When `COLLABORATION_EVENT_TRANSPORT=upstash` is explicitly enabled, the runtime creates the Upstash transport and PostgreSQL outbox repository, and the realtime gateway opportunistically dispatches after durable document and presence mutations. The HTTP endpoint `GET|POST /internal/outbox/dispatch` also runs a batch and requires `Authorization: Bearer $COLLABORATION_OUTBOX_DISPATCH_SECRET`; it is intended for trusted manual operations. A separate private Vercel Schedule targets `api/outbox-dispatch.js` every 30 minutes. That function creates a short-lived PostgreSQL pool, applies migrations, dispatches one bounded batch of up to 10 events (aligned with the default dispatch concurrency), and closes its resources without starting a realtime gateway. It is a retry/recovery fallback; normal event delivery remains opportunistic. Role changes now create `presence.changed` outbox records in the same PostgreSQL transaction as the lease-role update.

### Vercel Schedules fallback

The repository now declares a private static Vercel Schedule named `outbox-retry`, targeting `api/outbox-dispatch` every 30 minutes. The handler uses `@vercel/schedules` `handleSchedule()` and is marked with the `schedule/v1beta` trigger, so it has no public URL and does not need the manual endpoint's bearer secret. It no-ops unless `COLLABORATION_EVENT_TRANSPORT=upstash`; in Upstash mode it uses a short-lived pool with a maximum of two connections and runs one batch of up to 10 events, matching the dispatcher's default concurrency. The normal realtime gateway still dispatches immediately after durable writes.

Vercel Schedules entered public beta on 5 November 2026 and is available on all plans. On Hobby, schedules have a 15-minute jitter window, may run as frequently as every 15 minutes, and have a 5,000-run monthly limit. The project uses a 30-minute cadence to leave room for preview/production execution and keep scheduled retry as a fallback rather than the primary delivery mechanism. Schedule invocations are billed/limited as ordinary Function invocations; no queue or paid Vercel plan is required by this configuration. The feature is beta and limits may change.

References: [Vercel Schedules overview](https://vercel.com/docs/schedules), [Handling scheduled runs](https://vercel.com/docs/schedules/handle-runs), [Schedules limits](https://vercel.com/docs/schedules/limits), [Vercel Schedules public beta announcement](https://vercel.com/changelog/vercel-schedules-is-now-in-public-beta).

**Upstash REST command budget:** Upstash Free currently includes 500,000 commands/month; REST requests are billed per Redis command, and Pay-as-You-Go is $0.20 per 100,000 commands. With a 60-second fallback poll, two gateways use about 172,800 XREAD/XRANGE commands/month. Pub/Sub subscriptions reconnect when their Vercel Function instances are recycled (the current 300-second function duration means roughly 17,280 additional SUBSCRIBE operations/month and 17,280 startup cursor captures for two continuously active gateways). The estimated baseline is therefore about 207,360 commands/month before event traffic. Each durable event costs approximately four Redis commands across two gateways: XADD, PUBLISH, and one XREAD per gateway. This leaves roughly 73,000 events/month within the 500K Free budget before other commands; actual usage must be measured. Upstash states that upgrading to Pay-as-You-Go requires a credit card and that the first 500K commands are not free after upgrade. Do not upgrade or lower the fallback interval without explicit cost approval.

Pub/Sub SSE provides the low-latency wake-up path; 60-second polling is only a recovery fallback. If Pub/Sub is unavailable, the gateway fails closed and falls back to periodic stream reconciliation, so interactive latency can temporarily rise to the polling interval. Validate real event latency, function recycling, reconnects, and command usage with two gateways before production. The Pub/Sub SSE endpoint and REST billing semantics are documented by Upstash; [Redis pricing](https://upstash.com/pricing/redis), [REST API and SSE Pub/Sub](https://upstash.com/docs/redis/features/restapi).

### Upstash Streams adapter prototype

A credential-free adapter prototype now exists in `packages/persistence/src/upstash-stream-transport.js`:

- Publishes validated collaboration events with Redis `XADD`, using approximate `MAXLEN` trimming and a bounded stream size.
- Reads with `XREAD` using an independent cursor for each gateway. It deliberately does not use consumer groups, which would distribute messages rather than fan out every event to every gateway.
- Uses REST polling because Upstash's REST API supports non-blocking `XREAD` but not blocking `XREAD`/`XREADGROUP`.
- Exposes `captureCursor()`. The caller must capture the stream tail **before** reconciling authoritative PostgreSQL state, then pass that cursor to `subscribe()`. Events appended after the captured cursor are delivered after reconciliation; duplicates are expected and must be harmless.
- Does not persist gateway cursors across Function restarts. Each gateway captures a fresh cursor before authoritative PostgreSQL reconciliation and subscribes from that cursor. The adapter checks the oldest retained stream ID before every poll; if trimming has passed the cursor, it requires an `onGap` handler, captures a new cursor before reconciliation writes, closes existing clients, expires stale presence leases, and resumes only after reconciliation. The realtime gateway fails closed on polling errors and becomes healthy again only after a successful poll. Stream retention must still be sized for expected outages.
- Includes mocked REST tests for XADD, XREVRANGE, XREAD, independent gateway fan-out, cursor advancement, validation, and API errors. CI run [#532 / 47835097540](https://github.com/Lvc4br/collaboration-platform/actions/runs/47835097540) passed both foundation and Windows jobs on commit `28895e407f8404ad2700219b8e174505e7cf799c`, including the adapter tests and full PostgreSQL-backed suite.

The adapter is now wired into `attachRealtime()` and the runtime behind `COLLABORATION_EVENT_TRANSPORT=upstash`. Remote Upstash REST URLs must use HTTPS; HTTP is accepted only for loopback development, and URLs containing embedded credentials, query parameters, or fragments are rejected so the bearer token is not accidentally sent over an insecure or ambiguous endpoint. The gateway publishes each XADD stream entry and a Pub/Sub wake-up. Subscribers use Upstash REST `SUBSCRIBE` over Server-Sent Events (SSE) to wake immediately, then XREAD the durable stream from their independent cursor. A 60-second XREAD/XRANGE fallback reconciles missed wake-ups and checks stream trimming; when a gateway captured an empty stream (`0-0`) and entries appear before its first read, it also performs PostgreSQL-backed gateway reconciliation before advancing, because those entries may already have been trimmed; override with `UPSTASH_REDIS_POLL_INTERVAL_MS` (1–60 seconds) and `UPSTASH_REDIS_GAP_CHECK_INTERVAL_MS` (1–600 seconds). Vercel Function recycling closes the SSE connection; the subscriber reconnects and replays from its cursor. The PostgreSQL document and presence repositories only write transactional outbox rows when Upstash mode is enabled; the default PostgreSQL LISTEN/NOTIFY path avoids accumulating unused queue records. Runtime configuration requires `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, and a random secret of at least 32 bytes in `COLLABORATION_OUTBOX_DISPATCH_SECRET`; the stream key is configurable through `UPSTASH_REDIS_STREAM_KEY` and defaults to `collaboration:events`. No Upstash database, token, account, or billing resource has been created, and no credentials are required to run mocked tests. The Vercel entrypoint does not enable Upstash automatically: the feature remains off unless the environment variables are deliberately configured.

References: [Upstash REST API](https://upstash.com/docs/redis/features/restapi), [Upstash XADD](https://upstash.com/docs/redis/sdks/ts/commands/stream/xadd), [Upstash XREAD](https://upstash.com/docs/redis/sdks/ts/commands/stream/xread).

### Recommended direction

Do not replace the document journal or PostgreSQL source of truth with a pub/sub service. Keep transport payloads small (session/document identifier, event type, and committed sequence); gateways must load authoritative document state from PostgreSQL before publishing updates to connected clients.

**Revised provisional preference: prototype Upstash Redis Streams before Supabase Broadcast.** The decisive requirement is independent fan-out: every active gateway must observe every relevant event. Redis Streams supports independent XREAD cursors, whereas consumer groups would distribute work and are therefore the wrong primitive for gateway fan-out. Its REST API supports non-blocking reads, so the prototype must explicitly measure polling latency and command consumption.

A reliable design also needs a transactional outbox in the authoritative PostgreSQL database. The application should commit the document/presence change and its outbox record in the same database transaction. A relay then appends the outbox event to the stream using a stable event ID; retries must be idempotent, and gateways must tolerate duplicates and out-of-order delivery. The stream is a notification/recovery transport, not the source of truth. Each gateway stores its own cursor and, after reconnect or cursor expiry, reconciles from PostgreSQL before serving clients. Stream trimming must never be allowed to make an un-reconciled gateway appear healthy.

Supabase Realtime Broadcast remains a valid alternative if managed push fan-out is more important than independent event-log cursors. However, server subscribers consume one connection per warm Function instance and count as recipients of every message. Broadcast Replay only applies to messages published from the database into Supabase's own realtime.messages table; it does not automatically replay arbitrary messages sent through the REST Broadcast API. Since this project currently treats its separate PostgreSQL database as the source of truth, Supabase would still need an outbox/relay and explicit recovery design. Its replay window (72 hours, maximum 25 messages per request) is not a substitute for the repository's document journal.

Upstash Free currently lists 250 MB, 500,000 commands/month, and 10 GB monthly bandwidth; Pay-as-you-go starts at $0.20 per 100,000 commands. Supabase Free currently lists 200 concurrent Realtime connections and 2 million messages/month; overage pricing is $2.50 per million messages and $10 per 1,000 peak connections on paid plans. These are published quotas, not a cost forecast. Check current limits and billing controls before any account or resource is enabled.

**Next isolated spike:** add end-to-end tests for the newly wired path using two independent gateway runtimes and a real Upstash test database only after explicit resource approval. Prove both gateways observe the same committed event, inject duplicate and out-of-order deliveries, interrupt one consumer, trim/expire its cursor, and verify that it reconciles from PostgreSQL before resuming. Measure command volume and event lag. Compare with a Supabase Broadcast prototype only if Streams fails the latency/cost/reliability target. Do not select either for production until two gateways converge to identical persisted state under disconnects, missed notifications, reconnects, and concurrent writes.

If the team must use only the existing Vercel and GitHub accounts and avoid a second provider, retain PostgreSQL as the transport baseline and block Vercel scale-out until listener availability and the global connection budget are solved. No Upstash or Supabase resource has been created or connected.

## Proposed implementation sequence

1. [x] **Extract server construction:** create a reusable async factory for environment validation, PostgreSQL setup, migrations, HTTP server creation, realtime attachment, and readiness. Keep the self-hosted process bootstrap and graceful shutdown.
2. [x] **Add Vercel entrypoint:** create a Node.js Function entrypoint that exports the initialized HTTP server and routes existing HTTP endpoints and `/v1/realtime` WebSocket upgrades through the catch-all function. Validate routing in a real preview before treating it as accepted.
3. [x] **Add deployment capability flags:** explicitly disable shared-terminal request/relay for the Vercel pilot. Defaults remain unchanged for self-host deployments. Tests verify the disabled mode rejects terminal events.
4. [x] **Wire durable cross-instance events:** connect the Upstash Streams adapter to `attachRealtime()`, the PostgreSQL outbox dispatcher, startup reconciliation, cursor-gap recovery, and protected manual/scheduler dispatch endpoint. Keep the existing PostgreSQL LISTEN/NOTIFY path as the default self-host mode. Two-gateway live acceptance remains pending.
5. **Configure project root and build:** Vercel project root should be repository root so npm workspaces and packages are available. Configure the correct Node.js runtime, include the workspace files needed by the function, and keep secrets in Vercel Environment Variables. Do not commit `.env`, database URLs, or credentials.
6. **Deploy only a preview first:** verify `/health`, session creation/join, WebSocket upgrade, edits in both directions, presence, role changes, PostgreSQL durability, forced reconnect, and cleanup.
7. **Two-computer acceptance:** use two physical computers and preferably different networks. Keep the deployment private to trusted TCC participants; do not mark the PR ready or merge based on a green build alone.

## PostgreSQL provider evaluation

Vercel Marketplace offers PostgreSQL integrations including Neon and Supabase. The presence of a Marketplace integration does not by itself prove compatibility with this application's dedicated listener requirements.

Evaluate a provider against these requirements before provisioning:

- PostgreSQL 16-compatible SQL and migrations.
- Secure TLS connection from Vercel Functions.
- Session-pinned direct connections for two dedicated `LISTEN/NOTIFY` listeners per active server instance, or a reviewed alternative transport; transaction poolers are not compatible with those listeners.
- Explicit connection limits and a documented pooling mode.
- A free/low-cost tier suitable for a short private pilot, with current quotas checked before enabling.
- Backup/export and deletion controls.

Do not create a paid resource without explicit owner approval.

## Acceptance criteria for this architecture branch

- [x] Reusable server factory preserves self-hosted startup and shutdown behavior (CI passed).
- [x] Vercel Node.js Function exports the initialized HTTP server and registers WebSocket upgrade handling (real Vercel routing still needs preview acceptance).
- [ ] Function build includes all required npm workspace modules and migrations.
- [ ] Hobby maximum WebSocket duration and reconnect are tested end-to-end.
- [x] Terminal is unavailable in Vercel mode until cross-instance relay is implemented (unit test passed).
- [x] Optional Upstash Streams runtime wiring is feature-gated; no credentials or remote resource are required for the default self-host mode.
- [ ] Upstash live credentials, two independent gateway consumers, event fan-out, cursor trimming/reconciliation, and cost/latency are tested against a provisioned test resource.
- [x] A private 30-minute Vercel Schedule targets a short-lived outbox dispatcher; live execution remains pending Preview acceptance.
- [ ] PostgreSQL `LISTEN/NOTIFY` works with the chosen direct/session endpoint across multiple function instances; Neon transaction-pooler URLs are explicitly excluded for listener connections.
- [ ] Listener suspension/reconnect and missed-notification reconciliation are tested; Neon Free scale-to-zero is not treated as durable pub/sub.
- [ ] Per-instance pool sizing respects provider limits under concurrent instances.
- [ ] Secrets are configured only through Vercel environment variables.
- [ ] Preview deployment passes the full two-computer acceptance checklist.
- [ ] Cost and resource limits are reviewed before production use.

## Current conclusion

**Vercel is a credible deployment target, not a drop-in host for the current process.** The reusable runtime, Vercel Function adapter, terminal capability gate, optional Upstash Streams gateway path, PostgreSQL transactional outbox, opportunistic dispatch hooks, and protected batch-dispatch endpoint are implemented on `feat/vercel-functions-pilot`. The new path has only mocked/CI validation; it has not been exercised with real Upstash credentials or on Vercel because no remote database or Vercel project has been provisioned. Keep the existing self-host Docker/PostgreSQL/Caddy deployment as the validated reference and keep both release and Vercel PRs in Draft until the Preview and two-computer acceptance gates pass.
