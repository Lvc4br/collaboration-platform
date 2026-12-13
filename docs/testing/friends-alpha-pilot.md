# Friends alpha pilot — controlled test plan

**Status:** NOT AUTHORIZED FOR A REAL FRIENDS TEST YET  
**Release line:** 0.1.0 development preview / pre-alpha  
**Preparation branch:** `prep/marketplace-package-fixes`

This document defines the gate for the first small external test. It is not evidence that a package or deployment is ready. Do not distribute an unverified VSIX or expose a development server to the internet.

## Current decision

The feature line contains session creation/joining, participant roles, presence, Yjs text collaboration, reconnect handling, and local recovery. However, the current preparation branch has not completed its automated test suite, clean VSIX packaging, or two-computer acceptance. The server and extension changes are also part of an unmerged development branch stack.

**Do not invite friends to use this build for real work yet.** Do not use it with private source code, credentials, customer data, or files that are not backed up in a normal Git remote.

A same-machine smoke test using two VS Code Extension Development Hosts is a development check, not an external pilot and not proof of network readiness.

## Hard gates before inviting anyone

All items below must be completed against the exact same commit:

- [ ] The complete local verification command `npm run verify` finishes successfully.
- [ ] All relevant feature branches/PRs are reviewed and integrated into a single candidate commit; no participant uses a different server/client protocol revision.
- [ ] A clean VSIX is generated from that candidate and its manifest, dependencies, resources, localization, license, and package contents are inspected.
- [ ] The VSIX installs and activates in a clean stable VS Code profile on each supported operating system selected for the pilot.
- [ ] The server is deployed behind HTTPS with PostgreSQL; the database and application ports are not directly exposed.
- [ ] Secrets are generated and stored outside source control; health checks, backups, and a restore exercise are completed.
- [ ] The two-computer acceptance checklist in `docs/deployment/tcc-pilot.md` passes for collaboration, role changes, reconnect, and session closure.
- [ ] A security review finds no unresolved critical/high issue for the intended pilot.
- [ ] The host and every participant understand that invitation tokens are bearer secrets and workspace sharing sends the contents of explicitly approved open text documents.
- [ ] Shared terminal remains disabled for the first pilot. It runs with the host user's OS permissions and is not sandboxed.

If any gate is incomplete, keep testing internal and do not distribute the build.

## Build and install the candidate — only after all hard gates pass

From a clean checkout of the signed-off candidate commit:

```bash
npm install
npm run prepare:vsix
code --install-extension apps/vscode-extension/collaboration-platform.vsix
```

Confirm the installed extension version in VS Code on every participant computer. Use the exact same VSIX file for all participants and record its SHA-256. Do not distribute a VSIX from an earlier commit or from a different build run.

Deploy the matching server commit using the HTTPS/PostgreSQL procedure in `docs/deployment/tcc-pilot.md`. Do not use the local in-memory development server for an internet-based friends test.

## First friends test scope — after all gates pass

Keep the first session to 2–3 trusted participants and one disposable repository.

1. Create a fresh test project with no secrets or personal/customer data.
2. Confirm every computer has the same candidate VSIX and the same HTTPS server URL.
3. The host creates a session and shares the invitation privately with the intended testers only.
4. Each participant joins and confirms their displayed name and role.
5. The host explicitly approves workspace text sharing. Declining must leave file contents unshared.
6. Test simultaneous edits in one disposable text file in both directions.
7. Test owner/editor/viewer transitions, including confirming that a viewer cannot make persistent edits.
8. Disconnect one participant's network, reconnect, and compare the final file with the expected result.
9. Have a participant leave, then have the owner close the session.
10. Revoke or rotate the invitation and verify the previous invitation cannot be reused.

Do not test shared terminal in this first session. Do not use the test session as the only copy of any work.

## Record every run

For each run, record:

- Candidate commit SHA and VSIX SHA-256.
- Server deployment version and database migration level.
- VS Code version, extension host OS, and network type for each participant.
- Which checklist steps passed, failed, or were skipped.
- Relevant sanitized logs and exact reproduction steps.

Never record invitation tokens, access/refresh credentials, database URLs, private keys, or source files containing secrets.

## Stop conditions

Stop the session and preserve logs if any of these occur:

- A participant sees a document they were not explicitly allowed to share.
- A viewer can make a persistent edit.
- A revoked/closed session continues accepting realtime operations.
- A reconnect loses an acknowledged edit or duplicates/corrupts document content.
- Credentials or invitation secrets appear in logs, screenshots, or shared files.
- The server becomes unstable or database persistence errors appear.

After a stop condition, do not resume the pilot until the issue is reproduced, fixed, and the relevant acceptance tests pass.

## Current next action

Finish static hardening, restore a safe test/build environment, run `npm run verify`, resolve failures, and only then prepare the candidate VSIX and HTTPS deployment. This guide must be updated with the exact tested commit and actual evidence before changing its status from NOT AUTHORIZED.
