# Security Policy

This project is in pre-alpha. Do not use it to expose production workspaces, terminals, credentials, or sensitive data.

## Reporting a vulnerability

Do not publish exploitable vulnerability details in a public issue. Use GitHub private vulnerability reporting when enabled. Include affected component/version, impact, reproducible steps, and mitigation if known. Do not include real credentials, customer data, or private source code.

## Credential lifecycle status

The credential lifecycle implementation is present on the current feature branch chain in PRs #78–#81, but it is not merged into `main` or released. Until the server, persistence, and VS Code client changes are all merged and released, treat the current `main` branch as retaining the old no-expiry credential limitation.

On the feature branch, access tokens are opaque bearer credentials. The default compatibility window is the 90-day absolute refresh-family lifetime; short access-token expiry (10-minute default) is opt-in through `COLLABORATION_CREDENTIAL_REFRESH_ENABLED=true` and must only be enabled after all supported VS Code clients can refresh. Refresh tokens are independently generated, stored only as hashes server-side, and rotated with a 30-day inactivity / 90-day absolute family lifetime. Refresh tokens authenticate only the dedicated refresh endpoint, never normal APIs or WebSocket upgrades. Reuse from a distinct refresh operation revokes the credential family; duplicate requests with the same operation ID do not revoke it.

Invitations are a separate bearer credential class. They expire after a finite lifetime (default 24 hours; configurable from 5 minutes to 7 days), are stored as hashes, and support owner-only rotation and revocation. Existing legacy invitations receive an expiry based on their original creation time plus 24 hours.

Migration 010 invalidates legacy access tokens immediately; existing participants must rejoin with a valid invitation after rollout. Never expose raw credentials in logs, screenshots, issue reports, shell history, URLs, or shared files. The extension stores the access/refresh pair together in VS Code SecretStorage.

## Security principles

- Least privilege for every participant and local agent.
- Explicit consent before terminal, filesystem, debug, or port access.
- No implicit execution of commands received from remote participants.
- Authorization enforced server-side, not only in the UI.
- Credential expiry is enforced at authorization time, not only by background cleanup.
- Refresh rotation and reuse detection are atomic and authoritative across gateways.
- Invitation credentials have finite expiry and owner-controlled rotation/revocation.
- Short access-token expiry must remain disabled until compatible extension versions are deployed.
- Audit security-sensitive actions.
- Protect secrets and sensitive files by default.
- Remote Collaboration Platform servers must use HTTPS; plaintext HTTP is permitted only for loopback development.
