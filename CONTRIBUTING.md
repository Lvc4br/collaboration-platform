# Contributing

Thank you for your interest in contributing.

## Before opening a pull request

1. Check existing issues and discussions to avoid duplicate work.
2. For substantial changes, open an issue or design discussion first.
3. Keep changes focused and explain the motivation.
4. Add or update tests and documentation.
5. Run `npm run validate` and `npm test`.

## Branch and commit conventions

- Do not commit directly to `main`.
- Use descriptive branches such as `feat/session-presence` or `fix/reconnect-state`.
- Follow Conventional Commits: `type(scope): summary`.
- Keep pull requests reviewable and include risks and test evidence.

## Engineering quality and release process

Follow [Engineering Governance, Quality and Secure Development Policy](docs/engineering/ENGINEERING_GOVERNANCE.md). Pull requests must include acceptance criteria, risk/compatibility impact, relevant tests, documentation and actual validation evidence. Use Conventional Commits and update the changelog for user-visible or operational changes.

Diagnostics integration is optional and subject to the [Diagnostics Integration ADR](docs/engineering/diagnostics-integration-adr.md); do not vendor or redistribute upstream artifacts until licensing and release compatibility are resolved.

## Security-sensitive work

Do not disclose vulnerabilities in public issues. Follow [SECURITY.md](SECURITY.md).

## Licensing

Contributions are made available under Apache License 2.0, as described by the repository license. Contributors retain copyright in their contributions.
