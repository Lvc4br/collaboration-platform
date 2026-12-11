# Collaboration Platform

> Open-source collaborative development platform for code editors. The first client is Visual Studio Code; the protocol and server are designed to remain editor-independent.

**Project status: pre-alpha / active development.** The current feature branch chain implements real-time collaborative text editing, participant presence, cursor and selection awareness, session roles, PostgreSQL-backed multi-gateway coordination, invitation expiry/rotation/revocation, rotating session credentials, a VS Code extension, and an early host-approved shared-terminal workflow. The terminal uses a pipe-based shell rather than a true PTY and is not full Live Share parity. Work is developed through stacked draft pull requests; these changes are not yet merged into `main` or declared production-ready.

**Release status (2026-12-11): NOT v1.0.0-ready.** A technical audit recorded critical persistence/ACK, snapshot receipt, and outbox ordering gaps, plus high-priority cross-gateway document consistency, workspace authorization/path safety, and Vercel/Upstash reliability work. See the [project audit report](docs/reports/2026-12-11-project-audit.md) and [roadmap](docs/roadmap/README.md). PRs #91 and #94 remain Draft; do not treat their feature-line implementation as merged or production-ready.

## What works on the current feature line

### Collaboration and sessions
- Create, join, inspect, and leave collaboration sessions.
- Owner, editor, and viewer roles with server-side authorization.
- Authenticated WebSocket transport, reconnect handling, presence snapshots, and live participant activity.
- Live role-change notifications across PostgreSQL-backed gateways.
- Per-session participant and connection limits, distributed rate limits, and bounded message queues.

### Collaborative editing
- Yjs-based shared text documents with durable PostgreSQL snapshots and update journal.
- Cross-gateway document update fan-out and consistent document-state recovery.
- Chunked large-document transfers with integrity verification and bounded resource use.
- Offline update reconciliation after reconnect; process-restart durability and post-commit ACK are still release blockers.
- Participant-colored cursor and selection awareness using Yjs-relative anchors.

### Visual Studio Code extension
- Sessions and Participants views, session lifecycle commands, and owner-managed participant roles.
- Live session summary and connection status.
- Workspace text sharing only after explicit user consent.
- VSIX packaging and CI validation artifact.
- Screen-reader labels and Brazilian Portuguese localization; English is the fallback.

### Self-hosting and deployment experiments
- Docker Compose deployment baseline with PostgreSQL.
- Numbered database migrations, backup/restore commands, retention safeguards, and Caddy TLS reverse-proxy example.
- PostgreSQL-backed leases and notification streams for multi-gateway coordination.
- Separate Vercel Functions + Upstash Streams compatibility spike; no live Vercel/Upstash acceptance has been completed.

## What is not implemented or not accepted yet

- Production identity, hardened account authentication, organization management, and SSO.
- Full PTY terminal parity, debugger, port forwarding, and remote execution beyond the explicitly approved shared-terminal pilot.
- A sandboxed local execution service.
- Browser dashboard, public SDK, additional editor clients, P2P transport, and authenticated relay.
- Production operations, monitoring, disaster-recovery exercises, multi-region guarantees, and Marketplace publication.
- Durable client-side recovery across Extension Host restart and protocol ACK after PostgreSQL commit.
- Full cross-gateway ordering/reconciliation acceptance for the optional Upstash outbox transport.
- Manual two-computer acceptance and real Vercel/Upstash deployment acceptance.

The shared-terminal pilot can execute commands on the host only after an explicit local approval prompt, starting in the selected workspace directory and bounded by the grant lifetime. The workspace is not a filesystem sandbox: commands run with the host user's normal OS permissions and may access other files. It is pipe-based: full-screen interactive programs and TTY-dependent tools are unsupported; avoid detached/background processes because process-tree cleanup is platform-dependent. Cross-gateway terminal relay is not implemented. Do not expose an unreviewed deployment to untrusted networks. Keep shared terminal disabled in the Vercel entrypoint and excluded from a general stable release until sandboxing and relay limitations are resolved.

## Architecture

The repository is a modular monorepo:

- `apps/server` — HTTP session API and authenticated realtime gateway.
- `apps/vscode-extension` — initial VS Code client.
- `packages/protocol` — versioned realtime message contracts and validation.
- `packages/sessions` — session lifecycle and authorization domain.
- `packages/persistence` — in-memory and PostgreSQL repository adapters.
- `packages/documents` — Yjs document engine and durable document state.
- `packages/permissions` — scoped local capability-grant domain.
- `docs/architecture`, `docs/security`, `docs/decisions`, and `docs/roadmap` — design and project status.

See [the architecture overview](docs/architecture/overview.md), [the roadmap](docs/roadmap/README.md), [the audit report](docs/reports/2026-12-11-project-audit.md), and [the security policy](SECURITY.md).

## Requirements

- Node.js 22 or newer
- npm 10 or newer
- Git
- Visual Studio Code 1.95 or newer to run the extension

## Run locally

Install dependencies and start the development server from the repository root:

```bash
npm install
npm run validate
npm test
npm run test:extension
npm run lint:extension
npm run start --workspace @collaboration-platform/server
```

The development server binds to `127.0.0.1:4317`; the default server still uses in-memory storage. For a PostgreSQL-backed deployment, set `COLLABORATION_STORAGE=postgres` and provide `DATABASE_URL` (or `DATABASE_URL_FILE`). Read [the server guide](apps/server/README.md) for the full configuration and [the VS Code guide](apps/vscode-extension/README.md) to launch two Extension Development Hosts and try a collaboration session.

To build the VS Code package:

```bash
npm run package:vsix --workspace collaboration-platform-vscode
```

The resulting VSIX is a local build artifact. CI artifacts are temporary validation outputs, not Marketplace releases.

For a small team pilot using PostgreSQL and HTTPS, follow the [TCC pilot deployment and two-computer acceptance guide](docs/deployment/tcc-pilot.md). A Vercel Functions deployment is under evaluation; see the [Vercel Functions pilot architecture gate](docs/deployment/vercel-functions-pilot.md). It is not yet deployable and does not replace the self-host baseline.

## Development workflow

- Do not commit directly to `main`; use focused feature branches and pull requests.
- Follow Conventional Commits.
- Include tests and documentation with behavior changes.
- Keep security-sensitive functionality opt-in, least-privilege, and auditable.
- Never commit credentials, access tokens, private keys, or real session data.

## License

Apache License 2.0. See [LICENSE](LICENSE).
