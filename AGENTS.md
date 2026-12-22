# Repository-wide AI and contributor rules

These rules apply to all implementation and maintenance work in this repository, including the VS Code extension, server, protocol, persistence, and deployment assets.

## Mandatory baseline
- Follow [the Privacy Engineering Baseline](docs/security/privacy-engineering-lgpd-baseline.md). It adapts the engineering practices of [goul4rt/lgpd-skills](https://github.com/goul4rt/lgpd-skills) as a mandatory project standard; it does not imply legal compliance or replace qualified legal/privacy review.
- Treat workspace files/code and all credentials as sensitive. Do not expose source content, tokens, invitations, refresh tokens, secrets, personal data, or raw message payloads in logs, diagnostics, tests, telemetry, screenshots, or documentation.
- Privacy/security-impacting features require data minimization, documented data flow, least-privilege authorization at server and capability boundaries, explicit user consent for sharing and separate approval for sensitive capabilities, defined retention/deletion, synthetic regression fixtures, and evidence-backed review.
- No hidden telemetry or collection. Any telemetry must be disabled by default, transparent, appropriately opt-in, withdrawable, and never collect workspace contents or credentials.
- Use VS Code SecretStorage for extension credentials. HTTPS is required except loopback development. Do not introduce cryptography without reviewed primitives and key-management documentation.
- Update the threat model, privacy baseline artifacts under `.lgpd/`, and release-readiness gates when relevant. Do not claim LGPD compliance, test success, security certification, or deployment acceptance without supporting evidence. Legal and organizational decisions require human review.
- If minors may be in scope, assess applicable LGPD/ECA Digital safeguards rather than assuming the system is adult-only.
- Preserve project workflow constraints: no direct commits to main; no merge, publish, deploy, or CI dispatch when CI freeze rules forbid it. Keep changes focused, add tests and docs, and state which checks were actually run.

## Before finishing a relevant task
Summarize changes, threat/privacy impact, unresolved assumptions, and validation status. If a mandatory checklist item cannot be verified, mark it pending instead of treating it as passed.

- Follow [Engineering Governance, Quality and Secure Development Policy](docs/engineering/ENGINEERING_GOVERNANCE.md) for version control, release management, quality gates, secure development, standards tracking and optional Diagnostics integration. This policy is mandatory for new work; do not treat its standards references as certification.
