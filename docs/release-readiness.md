# Release readiness — Collaboration Platform

**Assessment date:** 2026-12-13  
**Current release line:** 0.1.0 development preview  
**Repository status:** pre-alpha; no stable release or Marketplace publication  
**CI constraint:** GitHub Actions credits/tokens are exhausted. Do not dispatch workflows, builds, deployments, or package jobs until the user confirms resources have returned (estimated January 2027).

## Executive decision

The project has a substantial VS Code collaboration foundation, but it is **not yet ready for public Marketplace publication or production use**. A package manifest and packaging script exist; that is not equivalent to a verified, installable, supportable release. Keep the extension in controlled preview until the release gates below pass.

## Verified implementation present in the repository

- VS Code extension manifest, English and Brazilian Portuguese localization catalogs, Activity Bar views, commands, settings, README, Apache-2.0 license, and changelog.
- Invitation-based session creation/joining, rotation/revocation, participant roles, presence, Yjs text synchronization, awareness, reconnect reconciliation, and local durable document recovery.
- Server persistence and realtime gateway with PostgreSQL-backed session/document/presence state, outbox transport options, idempotent large-transfer replay, socket-scoped ACKs, connection-aware client retry/backoff, and self-hosting assets.
- Upstash gateway subscribers use independent durable `XREAD` cursors; Pub/Sub is only a wakeup optimization, with periodic stream-trim checks and PostgreSQL-backed gateway reconciliation. An empty-stream `0-0` cursor now also forces one reconciliation when entries appear, because a newly populated stream may already have trimmed events before the first read. Regression authored, not executed.
- Outbox dispatch now publishes independent aggregate heads with bounded concurrency (default 10) instead of serially consuming a shared lease; the focused regression is authored but not executed.
- Outbox dispatch waits for every in-flight event in a batch to settle before propagating an ACK/retry persistence failure, preventing the scheduler from closing its database/transport while sibling operations are still running. The scheduled worker claims 10 events per invocation to align with the default concurrency and avoid leaving a large tail of events leased but not yet started; regression authored, not executed.
- Remote extension server URLs require HTTPS; plain HTTP is accepted only for loopback development.
- Shared terminal is disabled by default. Enabling it executes commands with the host OS user's permissions; it is not an OS sandbox and remains a controlled-pilot feature.
- On POSIX hosts, the local agent now cleans up the detached shell process group when the shell exits, including background descendants; a regression test is authored but not executed. Windows natural-exit descendant cleanup is not equivalently verified, so shared terminal remains experimental and disabled by default.
- The local terminal broker revalidates the grantee's current editor role before shell startup, revokes stale grants after role/expiry denials, and rechecks broker/authority state after asynchronous agent authorization. Regression tests cover role downgrade and emergency-stop races; they are authored but not executed. Shared terminal remains experimental and disabled by default.
- Grant approval now rechecks broker availability and authoritative grant state both before and after asynchronous local-agent registration. This prevents an approval prompt that finishes after agent shutdown/session revocation from registering or retaining a stale grant. A focused regression covers agent exit while approval is pending; authored but not executed.
- Host-originated terminal input now checks the authoritative active-grant set before reaching the local shell and revokes a stale agent-side grant if authority has already withdrawn it. A regression covers external grant revocation before host input; authored but not executed.
- Remote terminal input and shell startup now perform a final authoritative grant check immediately before forwarding the input or starting the process, closing the caller-resumption window after asynchronous authorization. Two focused regressions cover revocation in that interval; authored but not executed.
- Local capability authorization now rechecks the emergency-stop state and reloads the grant after asynchronous role resolution, preventing an in-flight request from using a captured pre-revocation grant. Approval also rechecks expiry and emergency-stop state after consent/role prompts, while a generation counter invalidates stale reset confirmations. The VS Code bundle matches the shared source; regression tests are authored but not executed.
- VSIX staging explicitly includes both localization catalogs, source/resources/agent, README and license.
- Local recovery export/import, leave-session pending-operation checks, and offline journal preservation are implemented on the preparation branch; current-head automated execution remains pending.

## Release blockers

| Gate | Current assessment | Required evidence |
|---|---|---|
| VSIX package reproducibility | Partially hardened; not verified | The packaging CLI is pinned to `@vscode/vsce@4.1.1` and direct runtime dependencies across the extension/server/documents workspaces are pinned (ws 8.18.3, pg 8.16.3, yjs 13.6.27); the monorepo still lacks a committed lockfile for transitive dependency resolution. Add and validate lockfiles, generate the VSIX from a clean checkout, then inspect its file list and metadata. |
| Marketplace identity | Partially complete | A 128×128 PNG icon is now included at `apps/vscode-extension/resources/icon.png` and declared in the extension manifest; verify publisher ownership and access in the Marketplace publisher portal. |
| Clean installation | Not tested | Install the VSIX into a clean stable VS Code profile and verify activation, commands, views, settings, and uninstall. |
| Upgrade path | Not tested | Upgrade from the previous preview with an active session and pending local edits; verify credentials and recovery. |
| Two-machine acceptance | Not tested | Two independent machines, real network, session join, role downgrade, simultaneous edits, reconnect, and host shutdown. |
| Production deployment | Not accepted | HTTPS reverse proxy, PostgreSQL, backups and restore drill, secrets, monitoring, rate limits, and recovery exercise. |
| Security review | Incomplete | Review auth/session lifecycle, cross-gateway authorization, durable transfer ACK semantics, dependency supply chain, and terminal isolation/removal decision. |
| Reliability under failure | Not fully verified | Exercise DB outage/restart, partial and full transfer replay with the same transfer ID, disconnect during durable snapshot persistence, gateway loss, delayed event transport, duplicate delivery, automatic retry/backoff, stale-operation blocking/resync, leave with unacknowledged edits (including closed documents), and recovery without losing acknowledged edits. Confirm correlated operation errors settle only the correct socket-owned ACK. Verify dead-lettered aggregate heads visibly alert operators and have a documented, audited replay/repair procedure before later events for that aggregate are allowed to proceed. |
| Support and release operations | Incomplete | Public support/security contact, documented compatibility policy, release notes, rollback procedure, and incident handling. |

## Required acceptance matrix

1. **Extension install:** clean VS Code Stable profile; install local VSIX; activate without errors; confirm localized UI in English and Brazilian Portuguese.
2. **Collaboration:** two computers on separate networks; create/join/revoke invitation; editor/viewer transitions; reconnect after Wi-Fi loss.
3. **Documents:** concurrent edits in the same file; large transfer; partial-send retry; full start/chunk/complete replay after transient persistence failure; sender disconnect during a durable commit; close/reopen; extension-host restart; machine restart; verify acknowledged edits survive.
4. **Authorization:** queue a write while downgrading editor to viewer; cross-session document isolation; reject forged session envelopes; verify no unauthorized relay.
5. **Gateway/transport:** two PostgreSQL-backed gateways; gateway restart; delayed or failed Pub/Sub wakeup; durable polling; outbox ordering and dead-letter behavior. Validate dead-letter listing/replay authorization, audit rollback, concurrent replay attempts, and aggregate ordering; require per-operator identity or an explicitly accepted shared-secret audit limitation before production.
6. **Self-hosting:** clean Docker Compose deployment with HTTPS; health check; persistent data after restart; backup and restore; verify no secret appears in logs or repository.
7. **Package:** inspect VSIX contents, size, dependencies, manifest, icon, license, localization, and clean install/upgrade.
8. **Release:** all automated checks green on the exact release commit; manual acceptance signed off; security findings resolved or explicitly accepted; then create a signed-off release candidate before stable publication.

## CI freeze procedure

Until GitHub Actions resources return:
- Do not open or update PRs in a way that dispatches workflows.
- Do not run GitHub Actions, remote package builds, or deployments.
- Continue static code review, source-level fixes, documentation, and test authoring.
- Do not mark new tests as passed unless they were actually executed.
- After resources are confirmed available, run focused tests first, then the complete CI and Windows matrix, then package and inspect the VSIX.

## Release policy

- Keep current work on isolated preparation branches. Do not create or update PRs while CI resources are unavailable; do not merge, tag, publish, or deploy as part of this readiness audit.
- Treat 0.1.0 as a development preview, not a stable version.
- A Marketplace upload is allowed only after the package, install/upgrade, security, and two-machine acceptance gates pass.

- Realtime authorization coverage now includes both individual participant revocation and owner-driven full session closure for already-established WebSockets; the new regression is authored but not executed.
- Realtime disconnect cleanup now awaits document-awareness removal before releasing a connection lease, and sockets that close during initial presence synchronization explicitly leave their room and release the lease. Regression tests are authored but not executed.
- Passive review of the historical CI failure on `test/role-downgrade-queued-message-race` (`fa32824`) identified three realtime test timeouts: two used descriptive labels instead of wire message types, and the role-downgrade test waited for `session.join` before the guest WebSocket connected. Corrected all 29 descriptive queue waits and moved the join-presence wait after the guest receives its session snapshot. These corrections have not been executed; no new workflow was dispatched.
- Extended `scripts/validate-foundation.mjs` to reject literal realtime test queue waits that do not match a declared protocol message type (including the server-only `session.snapshot` message). Static source comparison found 100 literal queue waits and zero unknown types after the correction; the validator itself has not been executed.
- Hardened `scripts/init-selfhost-secrets.mjs` against path replacement races: secret files are staged through exclusive same-directory temporary files, initial creation uses atomic no-overwrite links, and forced rotation uses renames with rollback backups. Initial creation rolls back partial installs; forced rotation preserves backups if rollback fails. Added a regression for creation, permissions, no-overwrite behavior, and successful paired rotation, retaining symlink/hard-link refusal tests. An isolated local Node.js harness passed syntax, create, permission, rotation consistency, no-overwrite, symlink/hard-link refusal, and temp-cleanup checks; the committed deployment test and full suite remain unexecuted. Windows filesystem semantics remain unverified. See `docs/reports/2026-12-14-selfhost-secret-rotation-review.md`.
- Workspace document identity now resolves the workspace root and existing file canonically, rejects paths that escape the workspace through symlinks, rejects multiply linked files, and refuses ambiguous multi-root identities with duplicate or unsafe folder names. Added regressions for canonical in-workspace files, external symlinks/hard links, and duplicate multi-root names; authored but not executed.
- Server process shutdown now uses a shared idempotent coordinator: concurrent SIGINT/SIGTERM signals await the same cleanup promise, and shutdown waits for in-flight startup to settle before closing resources. Added unit tests for concurrent signals, startup failure cleanup, and invalid callbacks; authored but not executed. An isolated local harness for the coordinator logic passed 4/4 checks, but the committed repository test file and full server suite remain unexecuted.
- PostgreSQL transaction adapters now discard a pooled client when `ROLLBACK` itself fails, preserving both the original operation error and rollback error instead of returning a potentially poisoned connection to the pool. The server also observes idle-client pool errors to prevent unhandled EventEmitter failures during transient database/network outages. Focused regressions are authored but have not been executed; automatic recovery under real PostgreSQL outage/restart still requires integration acceptance.
- Runtime shutdown now stops HTTP ingress, waits up to `COLLABORATION_HTTP_SHUTDOWN_TIMEOUT_MS` (default 10 seconds) for active HTTP requests, then force-closes remaining HTTP connections before realtime and database teardown. A stalled-request regression is authored but has not been executed; upgraded WebSocket connections are handled by realtime shutdown separately.
- Runtime integer environment values and the HTTP port now require strict decimal digits and safe-integer bounds; values such as `32garbage`, `1.5`, and `1e2` are rejected instead of being silently truncated by `parseInt`. Added configuration regressions; authored but not executed.
- Recovery temp-file cleanup now matches the actual hash/UUID filenames, so abandoned temporary journals older than the safety window are eligible for cleanup; the existing regression test covers stale, fresh, and unrelated files. Execution remains pending.
- The root manifest now exposes `npm run test:all`, which runs the repository/server/persistence suite and the complete VS Code extension suite in sequence, plus `npm run verify` as a single local gate (`validate` + all tests + extension syntax lint). The README documents `npm run verify`; the extension syntax-lint script now includes `src/document-recovery-store.js`, which was previously omitted. These commands are authored but not executed on this branch.
- Added `docs/testing/friends-alpha-pilot.md` with a strict NOT AUTHORIZED gate, prerequisites for an external 2–3 person test, stop conditions, and evidence capture. The root README links to it. This explicitly prevents treating the current unverified pre-alpha branch as ready for friends to install.
- Extended `scripts/validate-foundation.mjs` to validate the VS Code extension's publisher/version/engine/entry-point/package script, exact runtime dependency pins, packaging inputs, and parity between English and Brazilian Portuguese localization catalogs. A source-level comparison confirms both catalogs currently contain 64 matching keys; the validation command itself has not been executed because the CI/build freeze remains active.
- Hardened `scripts/package-vsix.mjs` so an old VSIX is removed before packaging and a missing/empty output fails the package step; added an extension regression test for this behavior. The script and test have not been executed in this environment.
- Added a 128×128 PNG extension icon, declared it in the manifest, and extended foundation/extension checks to require the asset and verify its PNG dimensions/signature. The binary asset was confirmed present in the branch; automated tests remain unexecuted.
- Extended VSIX staging to include the extension changelog and repository `NOTICE` file alongside the license; added a regression assertion and a foundation check for the changelog. Packaging remains unexecuted.
- Added root command `npm run prepare:vsix`, which runs `npm run verify` before packaging, and documented it in both repository and extension READMEs. A foundation test asserts the command order; it has not been executed.


- **Outbox dead-letter ordering:** a dead-lettered event remains unpublished and therefore blocks later events for the same aggregate. This deliberately preserves aggregate order rather than silently skipping a failed mutation. Production acceptance requires an operator-visible inspection and audited replay/repair procedure. The protected internal inspection/replay endpoints and transactional audit trail are now implemented on this branch; they still require PostgreSQL integration and security acceptance. The operator label is self-declared: the shared bearer secret authenticates possession of the operator credential, not an individual human identity. Do not treat that label as verified attribution.

- Added protected internal outbox dead-letter inspection and replay endpoints. Both require the existing high-entropy outbox operator bearer secret; replay requires an operator label and reason, locks the event row, writes an audit record, and only then clears dead-letter state/reset attempts. The endpoint does not expose event payloads. Unit/integration and HTTP authorization regressions are authored but not executed.
- Reduced opportunistic gateway outbox claims from 50 to 10 to match default dispatch concurrency and avoid leasing multiple waves of events that have not started publishing yet.


- Added distinct HTTP liveness and readiness semantics: `/health` and `/live` report process liveness, while `/ready` performs a bounded PostgreSQL `SELECT 1` probe (2-second PostgreSQL query timeout and 2.5-second HTTP handler deadline). A stalled dependency check returns HTTP 503 rather than leaving readiness requests pending indefinitely, without leaking connection details. Both the Docker image and Docker Compose now gate container health on `/ready`, not liveness. Memory mode remains ready without an external dependency. Regression tests cover healthy readiness, dependency failure, explicit false, and liveness remaining available during dependency failure; authored but not executed.

- Extended the Docker/PostgreSQL CI integration workflow to wait on `/ready`, assert `/live` remains responsive, stop the database and require readiness to return HTTP 503, then restart PostgreSQL and require readiness recovery before checking persisted session access. This is an authored CI scenario only; no workflow run or runtime result has been observed for this branch.
- Runtime resource shutdown now attempts HTTP server closure, realtime gateway closure, and PostgreSQL pool closure in sequence even if an earlier cleanup step rejects. Failures are retained as causal errors and surfaced together as an `AggregateError` when multiple resources fail, preventing a realtime shutdown error from skipping database-pool cleanup. A focused regression test is authored but has not been executed; process-level behavior still needs runtime integration testing.
- Realtime shutdown now awaits the WebSocket server's close callback instead of returning while its server lifecycle may still be pending. It also continues through event subscription/transport cleanup when an individual close step fails, then reports retained causal failures; runtime initialization cleanup likewise attempts all partially created resources and preserves both startup and cleanup errors. Focused regressions are authored but have not been executed.
