# Local recovery export source-size bound

Date: 2026-12-13  
Branch: `prep/marketplace-package-fixes`

## Change

Hardened `DocumentRecoveryStore.exportAll()` so it checks the size of each journal file with filesystem metadata before reading its contents. The aggregate source-file size is capped at 90 MiB. If the cap is exceeded, export stops before loading the oversized file into memory.

Added a regression test using a sparse oversized file to verify that the exporter rejects it with the 90 MiB safety-limit error. The test does not need to allocate or write 90 MiB of actual file content.

The existing 64 MiB decoded-update limit remains in place. The import command retains its 90 MiB archive-file limit, so the export/import size limits are now aligned at the archive boundary.

## Validation

- Static inspection confirms the metadata size check occurs before `readFile()`.
- Regression test authored; not executed.
- No CI/CD Actions, remote builds, PRs, merges, deployments, or releases were triggered.
- GitHub CI/CD freeze remains active pending the user's confirmation that resources have returned.
