# Collaboration Platform

> Temporary codename: `collaboration-platform`

An open-source collaborative development platform. The first editor adapter targets Visual Studio Code; protocol and domain packages remain editor-neutral.

**Status: pre-alpha.** Session lifecycle, local HTTP API, first VS Code extension, and authenticated WebSocket presence are implemented on this feature line. Document synchronization is in an isolated Yjs engine spike; it is not yet connected to the WebSocket server or VS Code editor. Remote cursors, account identity, execution capabilities, and production deployment are not implemented.

## Implemented foundations

- `@collaboration-platform/protocol`: versioned envelopes and runtime message validation.
- `@collaboration-platform/sessions`: session lifecycle and owner/editor/viewer authorization.
- `@collaboration-platform/persistence`: in-memory repository plus PostgreSQL schema/adapter; bootstrap integration is tracked separately.
- `@collaboration-platform/server`: loopback HTTP API and authenticated WebSocket presence transport.
- `apps/vscode-extension`: Activity Bar, session lifecycle commands, SecretStorage, live connection state, participant list, and reconnect.

## Realtime presence currently supported

- Authenticated WebSocket upgrade with bearer token in the Authorization header.
- Server-side session/participant resolution.
- Session-scoped online participant snapshots and join/leave events.
- Multiple connections per participant.
- Ping/pong heartbeat and 8 KiB frame limit.
- VS Code participant list and bounded exponential reconnect.

Presence is in-memory and single-process. This is not yet collaborative editing: document buffers, Yjs, remote cursors, and selections are not synchronized.

## Product direction

Collaborative editing, secure local capabilities, cloud/P2P/relay/self-hosting, web dashboard, editor-neutral SDK, and professional/enterprise features are planned. See the [roadmap](docs/roadmap/README.md).

## Getting started

Requirements: Node.js 22+, npm 10+, Git.

```bash
npm install
npm run validate
npm test
npm run start --workspace @collaboration-platform/server
```

The local server binds to `127.0.0.1:4317`. The default server still uses in-memory storage. PostgreSQL is not yet selected by the bootstrap on this feature branch; its integration is tracked separately in the persistence pull request. Open `apps/vscode-extension` in VS Code and press `F5` to launch an Extension Development Host. Start the server, then create or join a session from the Collaboration Activity Bar.

Do not expose the prototype server publicly or use it with sensitive production workspaces.

## Documentation

- [Architecture overview](docs/architecture/overview.md)
- [Realtime transport](docs/architecture/realtime-design.md)
- [Implementation log](docs/status/implementation-log.md)
- [Visual identity](docs/design/visual-identity.md)
- [Threat model](docs/security/threat-model.md)
- [Roadmap](docs/roadmap/README.md)

## Development workflow

Use feature branches, Conventional Commits, focused pull requests, tests, and security review. Never commit credentials, tokens, private keys, or user data.

## License

Apache License 2.0. See [LICENSE](LICENSE).
