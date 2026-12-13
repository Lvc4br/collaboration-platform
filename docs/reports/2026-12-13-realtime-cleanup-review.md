# Realtime connection cleanup review — 2026-12-13

## Scope

Reviewed the realtime WebSocket disconnect path for ordering between document-awareness cleanup and presence-lease removal.

## Finding

The socket `close` handler previously started document-awareness removal without awaiting it, then independently removed the connection's presence lease. The database lease deletion also removes awareness rows associated with that connection, but the unawaited cleanup could race with the gateway's authoritative awareness refresh and made disconnect cleanup ordering implicit.

## Change

- `closeSocketDocuments` is now asynchronous.
- It removes the socket from each document subscriber set immediately, starts all per-document awareness removals, and awaits their settlement.
- If any awareness cleanup fails, the gateway enters the existing event-loss recovery path and evicts realtime clients rather than continuing with potentially stale awareness state.
- The socket `close` handler awaits document cleanup before releasing the presence lease.
- Added a regression test that blocks awareness removal and verifies the lease is not removed until awareness cleanup is released.

## Verification

Static inspection confirms the disconnect handler awaits `closeSocketDocuments` before `leavePresence`, and the regression test asserts this ordering.

The regression test has **not been executed**. No test suite, build, PostgreSQL integration test, multi-gateway acceptance test, or deployment was run as part of this change. CI resources remain unavailable according to the current project constraint.

## Remaining risks

- PostgreSQL concurrency and cross-gateway behavior still require live integration tests.
- Socket shutdown and database outage behavior require fault-injection tests.
- This change does not establish production readiness or authorize a release.
