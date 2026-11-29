# Security Policy

This project is in pre-alpha. Do not use it to expose production workspaces, terminals, credentials, or sensitive data.

## Reporting a vulnerability

Do not publish exploitable vulnerability details in a public issue. Use GitHub private vulnerability reporting when enabled. Include affected component/version, impact, reproducible steps, and mitigation if known. Do not include real credentials, customer data, or private source code.

## Security principles

- Least privilege for every participant and local agent.
- Explicit consent before terminal, filesystem, debug, or port access.
- No implicit execution of commands received from remote participants.
- Strong authentication and short-lived, revocable session credentials.
- Authorization enforced server-side, not only in the UI.
- Audit security-sensitive actions.
- Protect secrets and sensitive files by default.
