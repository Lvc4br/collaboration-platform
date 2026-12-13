# Ended-session recovery import guard

Date: 2026-12-13  
Branch: `prep/marketplace-package-fixes`

## Change

The local recovery import command now checks the persistent `leaveRecoveryPending` marker before opening an archive. If the server has already accepted departure from that session and local recovery is still pending, the command refuses to stage an imported journal into the ended session and explains that the imported edits cannot be replayed to the server.

This prevents a misleading workflow in which an archive is imported into a session whose membership has already been revoked. The warning is localized in English and Brazilian Portuguese. A regression assertion covers the guard.

## Related recovery protections

- Imported journals remain bound to the exact original session and document IDs.
- Existing local journals are never overwritten.
- Export checks the aggregate source journal size before reading each file.
- Imported operations replay with their original idempotency IDs and are removed only after ACK.

## Validation

- Static checks confirm the ended-session guard is present before the file picker and both localization entries exist.
- Export size check is present before journal `readFile()`.
- Regression tests authored, not executed.
- No GitHub Actions, remote CI, PR, merge, deployment, or release was triggered. The CI/CD freeze remains active.
