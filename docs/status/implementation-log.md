# Implementation Log

Last updated: 2026-11-29

This file records the repository state and distinguishes implemented behavior from proposals. The project is pre-alpha and must not be treated as a production-ready collaboration service.

## Repository and governance

- Public GitHub repository: `Lvc4br/collaboration-platform`.
- License: Apache-2.0.
- Mainline changes are expected through focused feature branches and pull requests.
- Conventional Commits, automated tests, and security review are part of the workflow.
- The Universal CI/CD repository is a separate project and is not part of this codebase.

## Implemented foundations

### Protocol and domain
- Versioned protocol envelope and runtime validation.
- Session creation and lifecycle domain.
- Owner/editor/viewer roles and authorization checks.
- Invitation tokens and participant access tokens are generated as random bearer secrets; persistence stores hashes rather than raw tokens.

### HTTP server
- `GET /health`
- `POST /v1/sessions`
- `POST /v1/sessions/:id/join`
- `GET /v1/sessions/:id` with bearer authentication
- `PATCH /v1/sessions/:id/participants/:participantId` for owner role changes
- `DELETE /v1/sessions/:id/participants/me`
- Request JSON body is limited to 8 KiB.
- Server binds to loopback (`127.0.0.1`) in its local entry point.

### VS Code extension feature branch

- Extension manifest and dedicated Activity Bar container.
- Sessions and Participants tree views.
- Start, join, leave, refresh, and settings commands.
- Invitation payload copied to clipboard.
- Access token stored in VS Code SecretStorage.
- Session metadata stored in VS Code global state.
- First SVG mark uses cyan, blue, and violet.
- CI validates extension JavaScript syntax and manifest tests.

### Persistence status

The repository contains an in-memory repository and a PostgreSQL adapter/schema. PostgreSQL bootstrap and migration runner work is tracked in a separate pull request and must not be described as merged into main until that PR is reviewed and merged. Durable integration tests against an actual PostgreSQL instance remain required.

## Not implemented yet

- WebSocket transport and live presence fan-out.
- Yjs/CRDT document synchronization.
- Remote cursor and selection rendering.
- Automatic reconnect and offline state recovery.
- Account identity, organization membership, SSO, and hardened production auth.
- Distributed rate limiting, durable audit events, production observability.
- Terminal, filesystem, debugging, or port-forwarding sharing.
- Cloud hosting, relay, P2P, and self-hosted deployment automation.
- Production-ready VSIX publishing and marketplace release.

## Current limitations and safe-use rules

- The server is a development prototype and must remain bound to loopback.
- Do not expose it to untrusted networks or use it with sensitive production workspaces.
- Treat invitation and access tokens as secrets.
- No remote execution capability exists; future execution features require explicit local consent, scoped grants, audit, revocation, and threat-model review.
- A green CI run validates the tested code paths only; it is not a security certification.

## Pull requests at the time of this record

- PR #1: PostgreSQL bootstrap and migration integration.
- PR #2: VS Code extension shell, initial visual identity, and HTTP session lifecycle integration.

PR status can change; consult GitHub for the current state.
