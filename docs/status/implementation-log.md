# Implementation Log

Last updated: 2026-11-29

This file records the current feature-line state. The project is pre-alpha; implementation does not imply production readiness.

## Repository and governance
- Public repository: `Lvc4br/collaboration-platform`.
- License: Apache-2.0.
- Feature branches, Conventional Commits, PR review, tests, and security documentation are expected.
- Universal CI/CD is a separate repository and is not modified by this project.

## Session and HTTP API
- Versioned protocol envelope and runtime validation.
- Session creation, invitation join, read, role change, and leave.
- Owner/editor/viewer roles.
- Random bearer credentials; persistence stores token hashes.
- HTTP JSON body limited to 8 KiB.
- Local entry point binds to `127.0.0.1`.

## VS Code extension
- Activity Bar container, Sessions and Participants views.
- Start/join/leave/refresh/settings commands.
- Invitation copied to clipboard.
- Access token stored with VS Code SecretStorage.
- Initial cyan/blue/violet SVG identity.
- Live status and participant view wired to realtime transport on this feature branch.

## Realtime presence
- WebSocket endpoint `/v1/realtime`.
- Authentication from bearer token in Upgrade Authorization header.
- Token hash resolved server-side to session and participant.
- Session-scoped in-memory rooms.
- Initial online participant snapshot.
- Join/leave fan-out.
- Multiple connections per participant counted before marking offline.
- Ping/pong heartbeat and 8 KiB maximum message size.
- Extension reconnects with capped exponential backoff.

## Persistence
The repository contains in-memory and PostgreSQL adapters/schema. PostgreSQL bootstrap/migration integration is tracked in a separate PR; do not describe it as merged into main until reviewed and merged. Real PostgreSQL integration tests remain necessary.

## Not implemented
- Collaborative document synchronization / Yjs.
- Remote cursors and selections.
- Active WebSocket invalidation on token revocation.
- Event rate limiting and account identity.
- Terminal, filesystem, debugging, or port-forwarding sharing.
- Cloud hosting, relay, P2P, self-hosted deployment.
- Production-ready VSIX publishing.

## Safe-use rules
- Keep the prototype server bound to loopback.
- Do not expose it to untrusted networks or use it with sensitive production workspaces.
- Treat invitations and access tokens as secrets.
- No remote execution feature exists. Future execution requires explicit local consent, scoped permissions, audit, revocation, and threat-model review.
- Green CI means the checked tests passed; it is not a security certification.

## Related pull requests
- PR #1: PostgreSQL bootstrap and migration integration.
- PR #2: VS Code extension, initial identity, docs, and HTTP session integration.
- PR #3: realtime WebSocket presence and VS Code presence UI (this feature line).
