# Collaboration Platform

> Open-source collaborative development platform for code editors. The first client is Visual Studio Code; the protocol and server are designed to remain editor-independent.

**Project status: pre-alpha / active development.** The feature-branch chain includes real-time collaborative text editing, participant presence, cursor/selection awareness, session roles, PostgreSQL-backed multi-gateway coordination, invitation lifecycle, rotating session credentials, a VS Code extension, and an early host-approved shared-terminal pilot. The terminal is pipe-based (not PTY) and is not full Live Share parity. Changes remain in stacked Draft pull requests; they are not all merged into `main`, and the project is not production-ready.

**Current release gate:** PR #97 proposes an additive PostgreSQL migration for empty-document snapshot receipts at sequence zero. It is awaiting CI and real-PostgreSQL integration validation. Critical work remains for post-commit document acknowledgements, durable local recovery, outbox ordering, multi-gateway consistency, document path authorization, and operational acceptance. See the [latest project-state report](docs/reports/2026-12-11-project-state-followup.md) and [roadmap](docs/roadmap/README.md).

## What exists on the current feature line

### Collaboration and sessions
- Create, join, inspect, and leave collaboration sessions.
- Owner, editor, and viewer roles with server-side authorization.
- Authenticated WebSocket transport, reconnect handling, presence snapshots, and live participant activity.
- Live role-change notifications across PostgreSQL-backed gateways.
- Per-session participant and connection limits, distributed rate limits, and bounded message queues.

### Collaborative editing
- Yjs-based shared text documents with PostgreSQL snapshots and update journal.
- Cross-gateway document update fan-out and document-state recovery paths.
- Chunked large-document transfers with integrity verification and bounded resource use.
- Offline update reconciliation after reconnect (currently insufficient for process-restart durability).
- Participant-colored cursor and selection awareness using Yjs-relative anchors.

### Visual Studio Code extension
- Sessions and Participants views, session lifecycle commands, and owner-managed participant roles.
- Live session summary and connection status.
- Workspace text sharing only after explicit user consent.
- VSIX packaging and CI validation artifact.
- Screen-reader labels and Brazilian Portuguese localization; English is the fallback.

### Self-hosting foundations
- Docker Compose deployment baseline with PostgreSQL.
- Numbered database migrations, backup/restore commands, retention safeguards, and Caddy TLS reverse-proxy example.
- PostgreSQL-backed leases and notification streams for multi-gateway coordination.

## What is not complete

- Post-commit ACK protocol and durable client-side document recovery across Extension Host restarts.
- Globally ordered outbox publication for each aggregate under concurrent workers and retries.
- Fully race-free cross-gateway document opening and complete presence/awareness behavior in the alternative transport.
- Explicit per-session document allowlists and robust realpath/symlink containment.
- Production identity, hardened account authentication, organization management, and SSO.
- Full PTY terminal parity, OS sandboxing, cross-gateway terminal relay, debugger, and port forwarding.
- Production operations, monitoring, disaster-recovery exercises, multi-region guarantees, and Marketplace publication.

The shared-terminal pilot can execute commands on the host only after an explicit local approval prompt, starting in the selected workspace directory and bounded by the grant lifetime. The workspace is not a filesystem sandbox: commands run with the host user's normal OS permissions and may access other files. It is pipe-based: full-screen interactive programs and TTY-dependent tools are unsupported; avoid detached/background processes because process-tree cleanup is platform-dependent. Cross-gateway terminal relay is not implemented. Do not expose an unreviewed deployment to untrusted networks. Keep this pilot out of a stable general release until isolation, lifecycle and relay are addressed.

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

See [the architecture overview](docs/architecture/overview.md), [the roadmap](docs/roadmap/README.md), and [the security policy](SECURITY.md).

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

For a small team pilot using PostgreSQL and HTTPS, follow the [TCC pilot deployment and two-computer acceptance guide](docs/deployment/tcc-pilot.md). A Vercel Functions deployment is under evaluation; see the [Vercel Functions pilot architecture gate](docs/deployment/vercel-functions-pilot.md). It is not yet validated as deployable and does not replace the self-host baseline.

## Development workflow

- Do not commit directly to `main`; use focused feature branches and pull requests.
- Follow Conventional Commits.
- Include tests and documentation with behavior changes.
- Keep security-sensitive functionality opt-in, least-privilege, and auditable.
- Never commit credentials, access tokens, private keys, or real session data.
- Do not create a `v1.0.0` tag until all release gates in the roadmap pass on the exact candidate commit.

## License

Apache License 2.0. See [LICENSE](LICENSE).
