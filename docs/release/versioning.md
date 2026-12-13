# Versioning and release policy

## Package boundaries

This repository is a private npm workspace that contains independently versioned components. The root workspace and server package are marked `private: true`; their npm version fields are repository metadata and are not the version installed by VS Code users.

| Component | Manifest | Current version on the TCC candidate | Release meaning |
|---|---|---:|---|
| Workspace | `package.json` | `0.4.0` | Internal workspace metadata; not a public release number |
| Server | `apps/server/package.json` | `0.2.0` | Private server package metadata; not currently published to npm |
| VS Code extension | `apps/vscode-extension/package.json` | `0.1.0` | User-facing extension/VSIX version |

## Source of truth

- The VS Code extension version in `apps/vscode-extension/package.json` is the source of truth for the VSIX version.
- `scripts/package-vsix.mjs` copies that manifest into the packaging staging directory and invokes `@vscode/vsce package`; it does not derive the VSIX version from the root workspace or PR title.
- A release candidate title, milestone, branch name, or server package version must not be presented as the installed extension version.

## Release procedure

1. Keep the extension version unchanged while the build is an untagged pre-alpha artifact.
2. Before publishing a named extension release, choose and record the intended SemVer version in the extension manifest.
3. Run the full CI and VSIX packaging workflow against the exact commit intended for release.
4. Verify the generated VSIX manifest version and record the artifact SHA-256 alongside the commit SHA.
5. Create a release/tag only after review and acceptance; the tag naming convention must identify the extension package unambiguously.
6. Do not reuse a published version for different VSIX contents. Any changed release artifact requires a new version.

## Current TCC candidate

The current PR is an integration candidate labelled `0.2.0`, but its packaged VS Code extension remains `0.1.0`. This is intentionally not silently rewritten: the extension version must be explicitly selected before a tagged release. The candidate is not a Marketplace release, and no GitHub Release is currently published.

## Versioning changes requiring a deliberate decision

- Whether the next TCC pilot should remain extension `0.1.0` or be promoted to `0.2.0`.
- The Git tag convention for independently versioned components.
- Whether to introduce a changelog/release automation tool once the project begins publishing regular releases.

Until those decisions are made, report the extension as version `0.1.0` and describe `0.2.0` only as the integration-candidate label.
