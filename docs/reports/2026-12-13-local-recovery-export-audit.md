# Local recovery export audit

Date: 2026-12-13

## Delivered

A new VS Code command, `Collaboration: Export Local Recovery` (`collaborationPlatform.exportRecovery`), exports the local recovery journals from extension global storage to a user-selected JSON file.

The export path is read-only:
- Scans the recovery journal directory and includes every regular `.json` journal.
- Validates the file name against the SHA-256 identity derived from its embedded session/document IDs.
- Validates schema, identity, operation IDs, base64 encoding, and the existing 16 MiB per-journal bound before including content.
- Preserves session ID, document ID, update timestamp, operation IDs, and Yjs update bytes (base64).
- Does not modify, clear, or delete source journals.
- Fails closed if any candidate journal is corrupted or mismatched; no partial export is written.
- Shows a modal warning that the file contains unsent document contents and operation metadata, and asks the user to choose a destination.

The command is contributed to the extension manifest and localized in English and Brazilian Portuguese.

## Tests added

- Export across multiple sessions/documents preserves operation IDs and exact update bytes.
- Source journals remain readable after export.
- Corrupted journal causes export to fail closed and the source file remains unchanged.
- Manifest activation and export command wiring are covered by static tests.

Tests were authored but not executed. No GitHub Actions or remote CI was triggered due to the user's CI/CD resource freeze.

## Security and limitations

The exported JSON contains the actual unsent document update payloads. It is sensitive source content, not merely diagnostic metadata. The UI warns users to store it securely and share it only with trusted people.

The export is a backup artifact, not an import/replay feature. It does not automatically restore data to a session, upload anything, or delete local journals. Import/recovery tooling needs a separate design with session ownership, identity validation, duplicate handling, and explicit user confirmation.

## Next work

- Design and implement a safe import/replay workflow, or a documented manual recovery procedure.
- Add command-level tests for the full leave-failure/restart/recovery sequence.
- Review disk-full, permission-denied, partial write, and atomic rename failure behavior.
- Add user-facing guidance for where exports should be stored and how to protect them.
