# Local terminal grant revalidation review — 2026-12-13

## Finding

The broker verified that a terminal grant was active and scoped to the canonical workspace directory before starting a local shell, but did not re-resolve the grantee's current editor role at that exact operation boundary. A participant could be downgraded after grant creation and before terminal startup.

The broker's generic authorization path also did not revoke the agent-side grant when the authority rejected use because the role had changed or the grant had expired.

## Change

- Terminal startup now calls the same authority-and-agent authorization path for the grantee's `start` action immediately before spawning the shell.
- Authority denials for `ROLE_NOT_ALLOWED`, `GRANT_EXPIRED`, and `GRANT_INACTIVE` now revoke the corresponding agent-side grant and remove it from the broker's known-grant registry.
- After the asynchronous agent authorization response, the broker checks that it is still available and that the authority still reports the exact grant/action as active. This closes the window where emergency stop or revocation could occur while the agent authorization request was pending.
- If terminal-start authorization fails, the broker attempts cleanup and does not start the process.
- Added a regression test that downgrades a participant to viewer after grant registration and verifies no shell-start request is sent and the agent-side grant is revoked.
- Added a regression test that triggers emergency stop while agent authorization is pending and verifies terminal startup is blocked and the agent grant is revoked.

## Verification

Static inspection confirms terminal startup revalidates the current authority and agent grant before calling `startTerminal`. The regression test is authored but **has not been executed**.

No extension test suite, build, Windows process-tree test, package, or deployment was run. CI resource limitations remain in effect.

## Remaining risks

- The shared terminal still executes with the local host user's OS permissions; it is not a sandbox.
- Windows descendant-process cleanup remains unverified.
- The feature remains opt-in, disabled by default, and unsuitable for untrusted participants until the security and platform acceptance gates pass.
