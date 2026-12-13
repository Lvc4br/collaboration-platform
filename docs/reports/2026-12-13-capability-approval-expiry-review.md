# Capability approval expiry review — 2026-12-13

## Finding

The host approval prompt can remain open while a grant's requested TTL elapses. The authority previously computed expiry before showing the prompt and then constructed the grant using that earlier timestamp without checking the current clock after consent. A slow or unattended approval prompt could therefore return a grant that was already expired.

## Change

- Re-checks the authority clock after the local consent prompt and after re-resolving the participant's role.
- Re-checks emergency-stop state after the final asynchronous role lookup, closing a race where an emergency stop could occur during that lookup and a grant could otherwise still be created.
- Authorization now rechecks emergency-stop state and reloads the grant from the registry after its asynchronous role lookup, so an in-flight authorization cannot use a stale pre-revocation grant object.
- Uses an emergency-stop generation counter so a reset confirmation that began before a newer emergency stop cannot later clear that newer stop.
- Rejects approval with `GRANT_EXPIRED` when the requested expiry has passed.
- Records an expired denial in the audit log.
- Uses the post-consent timestamp as the grant creation time, preserving the originally requested expiry rather than silently extending the requested TTL.
- Updated the VS Code-bundled authority from the shared capability package source.
- Added a regression test with a deferred approval prompt and a controllable clock that advances beyond the requested TTL.
- Added a regression test that triggers emergency stop while the final role lookup is pending and verifies no grant is created.
- Added a regression test that triggers emergency stop during authorization and verifies the captured grant cannot be used.
- Added a regression test that starts reset confirmation, triggers a newer emergency stop, and verifies the stale confirmation cannot resume capabilities.

## Verification

Static inspection confirms the expiry check occurs after the consent prompt and that the VS Code bundle is byte-for-byte identical to the shared source. The regression test is authored but **has not been executed**.

No test suite, build, package, or deployment was run. CI resource limitations remain in effect.
