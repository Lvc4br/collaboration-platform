# Collaboration Platform

> Temporary codename: `collaboration-platform`

An open-source collaborative development platform. The first editor adapter targets Visual Studio Code; protocol and domain packages remain editor-neutral.

**Status: pre-alpha.** Session creation, invitation-based joining, leaving, role management, local HTTP API, in-memory persistence, and a first VS Code extension shell are implemented on the current feature branch. PostgreSQL integration is being developed separately. Realtime document synchronization, WebSocket presence, remote cursors, and execution capabilities are not implemented.

## Implemented on this branch

- `@collaboration-platform/protocol`: versioned envelopes and runtime message validation.
- `@collaboration-platform/sessions`: session lifecycle and owner/editor/viewer authorization.
- `@collaboration-platform/persistence`: repository contract and in-memory adapter; PostgreSQL adapter/schema exist, with bootstrap integration tracked separately.
- `@collaboration-platform/server`: loopback-only HTTP API for creating, joining, reading, role changes, and leaving sessions.
- `apps/vscode-extension`: Activity Bar views, session lifecycle commands, clipboard invitation, status indicator, and VS Code SecretStorage for access tokens.

## Product direction

- Collaborative editing, presence, cursors, and selections.
- Session lifecycle, invitations, roles, and granular permissions.
- Secure local execution agent for explicitly granted terminal/debugging/port capabilities.
- Cloud, peer-to-peer, relay, and self-hosted connectivity.
- Web dashboard and editor-independent SDK/protocol.
- Optional communication and AI integrations.

## Architecture principles

1. Editor independence through versioned contracts.
2. Secure by default: local execution is opt-in, least-privilege, auditable, and permission-gated.
3. Modular monolith first; split services only when justified.
4. Resilient collaboration with reconnect, conflict handling, and state recovery.
5. P2P is opportunistic; authenticated relay/server paths remain available.
6. No remote shell execution by default.

## Repository layout

```text
apps/
  server/                   # Local-only HTTP API
  vscode-extension/         # First editor adapter
  web-dashboard/            # Planned
packages/
  protocol/                 # Versioned message contracts
  sessions/                 # Session lifecycle and authorization
  persistence/              # Repository adapters
  collaboration-engine/     # Planned realtime engine
  permissions/              # Planned capability policy
  sdk/                      # Planned public SDK
services/
  signaling/                # Planned
  relay/                    # Planned
infrastructure/
docs/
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

The server binds to `127.0.0.1:4317`. On this branch it uses in-memory storage by default; state is lost when the process restarts. Do not expose the prototype server publicly.

### Run the VS Code extension

Open `apps/vscode-extension` in VS Code and press `F5` to launch an Extension Development Host. Start the server from the repository root, then use the Collaboration Activity Bar view or Command Palette.

The extension currently creates, joins, and leaves sessions. It does not synchronize editor buffers yet.

## Development workflow

- Work on feature branches; do not commit directly to `main`.
- Use Conventional Commits.
- Keep pull requests focused and include tests and documentation.
- Never commit credentials, tokens, private keys, user data, or real session recordings.
- Security-sensitive changes require threat-model review.

## Project records

- [Architecture overview](docs/architecture/overview.md)
- [Current implementation status](docs/status/implementation-log.md)
- [Realtime transport design](docs/architecture/realtime-design.md)
- [VS Code visual identity](docs/design/visual-identity.md)
- [Roadmap](docs/roadmap/README.md)
- [Threat model](docs/security/threat-model.md)

## License

Apache License 2.0. See [LICENSE](LICENSE).
