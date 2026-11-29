# Collaboration Platform

> Temporary codename: `collaboration-platform`

An open-source, real-time collaborative development platform for code editors. The initial implementation targets Visual Studio Code while keeping the collaboration protocol and core domain independent from any specific editor.

**Status:** pre-alpha. The protocol and session-domain foundations are implemented; there is no network server, authentication system, or production collaboration runtime yet.

## Product direction

- Real-time collaborative editing, presence, cursors, and selections.
- Session lifecycle, invitations, roles, and granular permissions.
- Secure local execution agent for terminals, debugging, and port forwarding.
- Cloud, peer-to-peer, relay, and self-hosted connectivity modes.
- Web dashboard and editor-independent SDK/protocol.
- Optional communication and AI integrations.

## Architecture principles

1. Editor independence through versioned contracts.
2. Secure by default: local execution is opt-in, least-privilege, auditable, and permission-gated.
3. Modular monolith first; split services only when justified.
4. Resilient collaboration with reconnect, conflict handling, and state recovery.
5. P2P is opportunistic; authenticated relay/server paths remain available.
6. Security, threat models, and design decisions are documented.

## Repository layout

```text
apps/
  vscode-extension/
  web-dashboard/
  server/
packages/
  protocol/                 # Implemented: versioned message envelope and validation
  sessions/                 # Implemented: session lifecycle and role authorization
  collaboration-engine/
  permissions/
  sdk/
  shared/
services/
  signaling/
  relay/
infrastructure/
  docker/
  deployment/
docs/
  architecture/
  decisions/
  roadmap/
  security/
scripts/
tests/
```

## Getting started

Requirements: Node.js 22+, npm 10+, Git.

```bash
npm install
npm run validate
npm test
```

The current implementation is an in-process domain foundation. It does not yet provide network transport, persistent storage, authentication, or collaborative document merging.

## Development workflow

- Work on feature branches; do not commit directly to `main`.
- Use Conventional Commits (for example, `feat(protocol): define session events`).
- Keep pull requests focused and include tests and documentation.
- Never commit credentials, tokens, private keys, user data, or real session recordings.
- Security-sensitive changes require threat-model review.

## Current milestone

**M1 — Protocol and session domain foundation.** Next: authenticated server transport, server-derived identity, persistence, and integration tests.

See [the roadmap](docs/roadmap/README.md).

## License

Apache License 2.0. See [LICENSE](LICENSE).
