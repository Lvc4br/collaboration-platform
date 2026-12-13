# Local recovery import implementation

Date: 2026-12-13

## Delivered

Added the VS Code command `Collaboration: Import Local Recovery`.

The command:
- Requires an active collaboration session.
- Lets the user select a JSON recovery archive.
- Checks the archive file size (90 MiB maximum) before parsing.
- Only offers journals whose session ID exactly matches the currently active session.
- Lets the user select one document journal at a time.
- Requires explicit confirmation before writing.
- Refuses to import if a local journal already exists for that exact session/document identity.
- Requires the document to be closed in the current sync manager before import.
- Prompts the user to reload the VS Code window so the normal recovery restore path can load the imported Yjs updates.
- Does not upload, replay, or transmit archive data during import itself.

The recovery store validates the archive schema, exact session/document identity, operation IDs, canonical base64 payloads, non-empty updates, and the existing 16 MiB per-journal bound. Duplicate operation IDs are rejected. The imported journal is written using a temporary file and an exclusive hard-link operation so a concurrent or pre-existing destination cannot be overwritten.

The import remains a local staging operation. The existing document recovery flow applies updates when the user reloads and opens the matching session/document. Server-side idempotency receipts continue to govern subsequent update replay.

## Tests authored

- Matching journal imports and restores exact operation IDs/bytes.
- Existing local journal blocks import and remains unchanged.
- Different session ID is rejected and creates no destination journal.
- Command contribution, activation, current-session binding, non-overwrite messaging, and reload prompt.
- Archive file size is checked before reading/parsing.

Tests were authored but not executed. No GitHub Actions or remote CI was triggered.

## Safety boundaries and limitations

- Import requires the original session to be active and its ID to match. It does not remap journals into a different session.
- Only one document journal is imported per command invocation.
- If the original collaboration session has been permanently closed, this command cannot import its journal into a different session. A separate offline document recovery/export workflow would be needed for that case.
- The import is not a merge UI. It stages the journal for the normal Yjs recovery path after reload.
- Exclusive hard-link creation depends on filesystem support. If the filesystem does not support hard links, import fails safely rather than falling back to an overwrite-prone write.
- No source archive or existing journal is deleted.

## Next validation

- Run the VS Code extension test suite in a local environment when available.
- Add an integration test covering archive selection through reload and subsequent server ACK.
- Verify filesystem behavior on Windows, macOS, and Linux, particularly hard-link permissions and antivirus interference.
- Design a safe offline recovery path for sessions that no longer exist on the server.

## CI/CD constraint

GitHub Actions, remote builds, deployments, and PR creation remain paused under the user's instruction until CI/CD resources are restored and explicitly confirmed.
