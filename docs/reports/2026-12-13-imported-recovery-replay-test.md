# Imported local recovery replay integration test

Date: 2026-12-13  
Branch: `prep/marketplace-package-fixes`  
Scope: VS Code extension local recovery import and replay

## Change

Added an integration-style regression test to `apps/vscode-extension/test/document-sync.test.mjs` covering the complete local path:

1. Build an exported recovery archive with a stable operation UUID and a Yjs update.
2. Import the archive into the local recovery store for the exact session/document identity.
3. Start a fresh `DocumentSyncManager` against that store.
4. Verify the imported Yjs update is restored before the document sync response is processed.
5. Simulate the server applying the update but the first acknowledgement being lost.
6. Verify the imported operation remains pending and the retry reuses the exact original operation UUID.
7. Acknowledge the retry and verify the local journal is cleared only after acknowledgement.

The simulated server applies the same Yjs update twice; Yjs idempotency keeps the recovered document content correct.

## Safety and scope

- This is local recovery import into the original session/document identity, not migration into a different collaboration session.
- The test does not transmit data to an external server; the server behavior is simulated in-process.
- Existing journal no-overwrite and archive validation protections remain unchanged.
- No GitHub Actions, remote CI, deployment, PR, merge, or release was triggered.

## Validation status

- Test source was added and statically inspected for the fixture's document identity and stable operation ID assertions.
- Test execution is pending. GitHub CI/CD resources remain unavailable under the user's freeze instruction; no Actions were started.
- A local clone/test runtime was not available in this workflow, so this report does not claim that the test passed.
