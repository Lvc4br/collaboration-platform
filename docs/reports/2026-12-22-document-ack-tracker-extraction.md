# Document ACK tracker extraction

Date: 2026-12-22  
Branch: `prep/marketplace-package-fixes`

## Change

The extension's inline pending-ACK map and its timeout/settlement lifecycle were extracted into `apps/vscode-extension/src/document-ack-tracker.js`.

The tracker now owns:
- registration before the send callback runs;
- the 15-second default ACK timeout;
- rejection of a duplicate in-flight wait for the same operation ID;
- settlement only when both operation ID and socket identity match;
- settlement of pending operations when their owning socket closes;
- cleanup of all pending waits when the connection is stopped.

`RealtimeConnection` delegates ACK waiting and settlement to this internal module. The extension's public activation exports and wire protocol were not changed.

## Tests added (not executed)

`apps/vscode-extension/test/document-ack-tracker.test.mjs` adds focused tests for:
- matching operation/socket settlement;
- timeout while the socket remains available;
- duplicate in-flight wait rejection and retry after timeout;
- preventing a superseded socket from settling a replacement socket's operation;
- cleanup of all pending waits.

Important idempotency detail: a delayed ACK received on the same current socket with the same operation ID is still a valid confirmation of that idempotent operation. It must not be rejected merely because a retry was sent. Socket identity prevents an old connection from settling a wait owned by a replacement connection; operation ID identifies the durable logical operation across retries.

## Validation status

- Source and test files were fetched back from the target branch after commits.
- Tests were written but **not executed**.
- Lint script was updated to syntax-check the new module, but lint was **not executed**.
- No GitHub Actions workflow, build, VSIX package, deployment, or release was run.
- No PR was merged and `main` was not modified.

## Remaining validation

1. Run the extension test suite when the user confirms CI/build resources are available.
2. Add or run a WebSocket-level integration test covering the actual 15-second `RealtimeConnection` timeout, reconnect, late ACK delivery, and duplicate server ACK behavior.
3. Confirm ACK/rejection event payload validation and server idempotency behavior end-to-end.
