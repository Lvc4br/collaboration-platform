# Security Policy

This project is in pre-alpha. Do not use it to expose production workspaces, terminals, credentials, or sensitive data.

## Reporting a vulnerability

Do not publish exploitable vulnerability details in a public issue. Use GitHub private vulnerability reporting when enabled. Include affected component/version, impact, reproducible steps, and mitigation if known. Do not include real credentials, customer data, or private source code.

## Current credential limitation

Session access tokens are cryptographically random bearer credentials and are stored as hashes by the persistence layer. They are revoked when the participant leaves or the owner closes the session. **They do not currently have automatic time-based expiry.** A token that is copied or stolen may remain valid until one of those revocation events occurs.

This is a known pre-alpha limitation, not a production security guarantee. Do not expose tokens in logs, screenshots, issue reports, shell history, or shared files. Short-lived access-token expiry, refresh-token rotation, recovery/revocation controls, and account-backed authentication remain planned. The proposed lifecycle is documented in docs/architecture/session-credential-lifecycle.md; it is a design proposal, not implemented protection.

## Invitation credential limitation

Session invitation tokens are also bearer credentials. The current invitation is reusable while its session remains active and does not have automatic time-based expiry or a dedicated rotation/revocation flow. Anyone who obtains it may attempt to join that session until the session is closed. Share invitations only with intended participants and do not publish them in logs, screenshots, issue reports, shell history, or shared files.

The proposed invitation lifecycle (finite expiry, owner-controlled rotation/revocation, atomic join semantics, and abuse controls) is documented in docs/architecture/invitation-credential-lifecycle.md. It is a design proposal, not implemented protection. Do not assume invitation expiry or revocation exists until the server, persistence adapters, migration, extension, and integration tests have shipped together.

## Security principles

- Least privilege for every participant and local agent.
- Explicit consent before terminal, filesystem, debug, or port access.
- No implicit execution of commands received from remote participants.
- Session credentials must be revocable; automatic access-token expiry and refresh-token rotation are required before production use and are not yet implemented.
- Authorization enforced server-side, not only in the UI.
- Audit security-sensitive actions.
- Protect secrets and sensitive files by default.
- Remote Collaboration Platform servers must use HTTPS; plaintext HTTP is permitted only for loopback development.
