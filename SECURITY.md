# Security Policy

This project is in pre-alpha. Do not use it to expose production workspaces, terminals, credentials, or sensitive data.

## Reporting a vulnerability

Do not publish exploitable vulnerability details in a public issue. Use GitHub private vulnerability reporting when enabled. Include affected component/version, impact, reproducible steps, and mitigation if known. Do not include real credentials, customer data, or private source code.

## Current access-token limitation

Session access tokens are cryptographically random bearer credentials and are stored as hashes by the persistence layer. They are revoked when the participant leaves or the owner closes the session. **They do not currently have automatic time-based expiry.** A token that is copied or stolen may remain valid until one of those revocation events occurs.

This remains a known pre-alpha limitation. Do not expose tokens in logs, screenshots, issue reports, shell history, or shared files. Short-lived access-token expiry, refresh-token rotation, recovery/revocation controls, and account-backed authentication remain planned. The proposed lifecycle is documented in docs/architecture/session-credential-lifecycle.md; it is a design proposal, not implemented protection.

## Invitation credential lifecycle

The invitation lifecycle implementation is present on the current feature branch chain in PRs #78 and #79, but it is not merged into `main` or released. Once shipped, invitations will be stored as hashes, expire after a finite lifetime (default 24 hours; configurable from 5 minutes to 7 days), and support owner-only rotation and revocation. PostgreSQL join/rotation/revocation operations serialize on the session row, and invitation validity is checked against the database wall clock.

Until both server/persistence and VS Code changes are merged and released, treat the current `main` branch as retaining the old limitation: invitation tokens are reusable while a session remains active and have no expiry or dedicated rotation/revocation flow. Share invitations only with intended participants and do not publish them in logs, screenshots, issue reports, shell history, or shared files.

## Security principles

- Least privilege for every participant and local agent.
- Explicit consent before terminal, filesystem, debug, or port access.
- No implicit execution of commands received from remote participants.
- Session access credentials must be revocable; automatic access-token expiry and refresh-token rotation are required before production use and are not yet implemented.
- Invitation credentials must have finite expiry and owner-controlled rotation/revocation; this is implemented on the feature branch but not yet released.
- Authorization enforced server-side, not only in the UI.
- Audit security-sensitive actions.
- Protect secrets and sensitive files by default.
- Remote Collaboration Platform servers must use HTTPS; plaintext HTTP is permitted only for loopback development.
