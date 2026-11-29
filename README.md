# Collaboration Platform

> Temporary codename: `collaboration-platform`

An open-source collaborative development platform. The first editor adapter targets Visual Studio Code; protocol and domain packages remain editor-neutral.

**Status: pre-alpha.** The current feature branch contains authenticated sessions and WebSocket presence, PostgreSQL-backed persistence, Yjs document synchronization, bounded large-document transfers, opt-in VS Code workspace text sharing, and collaborator cursor/selection awareness with Yjs relative anchors. These capabilities are still under draft pull requests (#14–#25); they are not merged into `main` and are not production-ready.

## Implemented on the current feature line

- Versioned protocol envelopes and runtime message validation.
- Session lifecycle with owner/editor/viewer authorization, bearer-token hashing, and per-address HTTP rate limits.
- In-memory and PostgreSQL repositories, migrations, runtime storage selection, document journal, snapshot compaction, and idempotent transfer receipts.
- Authenticated WebSocket presence, document subscriptions, Yjs updates, state-vector synchronization, and subscriber-scoped fan-out.
- Bounded chunked transfers: 16 MiB maximum payload, 48 KiB raw chunks, SHA-256 verification, per-connection transfer limits, timeouts, and outbound backpressure.
- VS Code Activity Bar, session lifecycle commands, SecretStorage, participant list, and reconnect.
- Opt-in workspace text synchronization, sensitive-path exclusions, local/remote edits, offline update reconciliation, and viewer read-only behavior.
- Cursor and first-selection awareness, participant-colored decorations, and Yjs relative cursor anchors.

## Realtime and document synchronization

- WebSocket upgrades authenticate from the bearer token in the Authorization header; credentials are never placed in query strings.
- Session and document broadcasts are scoped to authorized connections.
- Document updates are validated and persisted before fan-out.
- Large initial sync, incremental sync, and incoming edits use bounded chunk transfers.
- Presence and document events have per-connection rate limits; transfer operations have separate chunk/start/control limits, and viewer writes are rejected.
- Awareness is ephemeral and currently single-process; distributed presence/fan-out is not implemented.

## VS Code workspace sharing

Workspace file sharing requires explicit consent. The extension synchronizes eligible text documents from the active workspace and excludes common secret files and directories, binary files, and content outside the workspace. Sharing can be disabled again from the extension. This protection reduces accidental exposure but is not a substitute for reviewing the workspace before sharing.

## Product direction and remaining work

A scoped local-capability grant model is implemented as policy groundwork, but the local agent and actual shared terminal/debug/port-forwarding operations remain unimplemented. Multi-instance fan-out, P2P/relay connectivity, self-hosted deployment guides, account identity, organizations, operational hardening, and additional editor adapters remain planned. See the [roadmap](docs/roadmap/README.md).

## Getting started

Requirements: Node.js 22+, npm 10+, Git.

```bash
npm install
npm run validate
npm test
npm run test:extension
npm run start --workspace @collaboration-platform/server
```

The development server binds to `127.0.0.1:4317`; the default server still uses in-memory storage in development. To use PostgreSQL, set `COLLABORATION_STORAGE=postgres` and `DATABASE_URL`; migrations run during startup. Production mode requires PostgreSQL and defaults to binding on `0.0.0.0`, so production deployments must be deliberately networked and protected.

Open `apps/vscode-extension` in VS Code and press `F5` to launch an Extension Development Host. Start the server, create a session, and invite a second development host. Accept the workspace-sharing consent prompt before sharing file contents.

Do not expose this pre-alpha server to untrusted networks or use it with sensitive production workspaces.

## Documentation

- [Architecture overview](docs/architecture/overview.md)
- [Realtime transport](docs/architecture/realtime-design.md)
- [Chunked document transfer](docs/architecture/realtime-chunked-document-transfer.md)
- [VS Code cursor and selection awareness](docs/architecture/vscode-cursor-selection-awareness.md)
- [Implementation log](docs/status/implementation-log.md)
- [Visual identity](docs/design/visual-identity.md)
- [Threat model](docs/security/threat-model.md)
- [Self-hosting with Docker Compose](docs/deployment/self-hosted-docker.md)
- [Roadmap](docs/roadmap/README.md)

## Development workflow

Use feature branches, Conventional Commits, focused pull requests, tests, and security review. Never commit credentials, tokens, private keys, or user data.

## License

Apache License 2.0. See [LICENSE](LICENSE).
