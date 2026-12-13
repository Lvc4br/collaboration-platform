# Realtime initialization disconnect review — 2026-12-13

## Finding

The WebSocket connection setup awaits authoritative presence reads before installing its normal `close` listener. If a client disconnected while either initialization read was pending, the handler could return without releasing the already-created presence lease or removing the socket from its room.

## Change

- Added a single cleanup path for sockets that fail or close before initialization completes.
- It removes the socket from its session room, clears empty-room cached presence, releases the connection lease, and requests outbox dispatch.
- The initialization path checks socket state after both awaited presence synchronization operations, covering disconnects during either read.
- The existing catch path now uses the same cleanup function, avoiding duplicated lease/room cleanup logic.
- Added a regression test that pauses the initial authoritative presence read, closes the WebSocket, resumes the read, and asserts that no active presence lease remains.

## Verification

Static inspection confirms both awaited initialization paths check the socket state and call the cleanup helper, and the regression test asserts the lease is gone after the blocked read resumes.

The regression test has **not been executed**. No unit suite, build, PostgreSQL integration, multi-gateway acceptance test, or deployment was run. CI resource limitations remain in effect.

## Remaining risks

- PostgreSQL lease cleanup and cross-gateway event delivery still require live integration and fault-injection tests.
- This change does not establish production readiness or authorize a release.
