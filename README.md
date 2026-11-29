# Collaboration Platform

> Temporary codename: `collaboration-platform`

An open-source, real-time collaborative development platform for code editors. The initial implementation targets Visual Studio Code while keeping the collaboration protocol and core domain independent from any specific editor.

**Status:** pre-alpha. The versioned protocol, session domain, and local-only HTTP session API are implemented. There is no production authentication, durable persistence, realtime document synchronization, or remote execution.

## Implemented foundations

- `@collaboration-platform/protocol`: versioned envelopes and runtime message validation.
- `@collaboration-platform/sessions`: immutable session lifecycle and owner/editor/viewer authorization.
- `@collaboration-platform/server`: loopback-only HTTP API with bearer-token session access and invitation flow.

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
  server/                   # Implemented: local-only HTTP session API
  vscode-extension/
  web-dashboard/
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
npm run start --workspace @collaboration-platform/server
```

The local API binds to `127.0.0.1:4317`. Read [the server guide](apps/server/README.md) before using it. It is not safe to expose publicly.

## Development workflow

- Work on feature branches; do not commit directly to `main`.
- Use Conventional Commits (for example, `feat(protocol): define session events`).
- Keep pull requests focused and include tests and documentation.
- Never commit credentials, tokens, private keys, user data, or real session recordings.
- Security-sensitive changes require threat-model review.

## Current milestone

**M1 — Session protocol, domain, and local API foundation.** Next: persistent storage, hardened authentication, WebSocket transport, and realtime sync.

See [the roadmap](docs/roadmap/README.md).

## License

Apache License 2.0. See [LICENSE](LICENSE).
