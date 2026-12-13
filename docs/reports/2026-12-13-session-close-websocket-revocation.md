# Session-close realtime authorization regression

**Assessment:** 2026-12-13  
**Branch:** prep/marketplace-package-fixes  
**Test status:** authored, not executed

## Scenario added
An owner creates a session, a guest joins and establishes a realtime WebSocket, and then the owner leaves. Owner departure closes the session and revokes every participant credential family. The guest's already-established socket attempts a subsequent presence update; the gateway must re-read the access identity and session state, reject the closed session, and close the socket with policy code 1008.

## Why this matters
Handshake-time authorization alone is insufficient: a WebSocket can outlive the session membership that authorized its creation. The realtime message queue already revalidates the token identity, active session status, and participant membership before processing each message. This regression test protects that behavior for full session closure, complementing the existing test for an individual participant leaving.

## Verification
- Test added to `apps/server/test/realtime.test.mjs`.
- No test execution was performed; GitHub Actions remain frozen under the user's CI/CD instruction.
