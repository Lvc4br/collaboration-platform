# Provisional data map

**Status:** draft based on source inspection; not a formal ROPA or legal determination.  
**Review date:** 2026-12-17.  
**Rule:** update this map whenever a feature changes a data flow. Never add real personal records to this file.

| Data category | Source / context | Purpose | Recipients / processing boundary | Storage observed | Lifecycle / open questions |
|---|---|---|---|---|---|
| Access and refresh credentials | Session authentication and refresh | Authenticate client requests and maintain session access | VS Code extension ↔ configured collaboration server | VS Code SecretStorage (extension.js:524-553) | Expiry/refresh behavior exists; verify logout, revoke, migration and secret deletion paths, backups and host platform guarantees. |
| Session identifiers, participant identifiers and roles | Create/join session and membership changes | Route collaboration, enforce permissions and render participants | Extension, collaboration server, connected session participants as required | VS Code global state for current session; server repository (implementation-specific) | Define session deletion, account/session retention, backup and export behavior. |
| Invitation token / invitation credential | Owner-generated invitation and join flow | Admit invited participants | Owner client, invitee input, server | Exact server persistence and client clipboard lifecycle not established in this review | Treat as secret; establish one-time/expiry/revocation behavior, redaction, clipboard exposure and retention. |
| Display names and participant metadata | User-provided display name and session membership | Identify collaborators in UI | Session participants and server | In-memory client maps and server presence/session repositories; durable storage depends on configured repository | Define visibility, minimization, deletion and retention. |
| Presence/activity and optional cursor | Window focus/activity and editor state | Show online/idle/focused state and collaboration context | Server and authorized session participants | Client runtime and presence repository; configured lease default 90 seconds | Confirm cursor is opt-in/necessary, lease expiry, persisted history and deletion. |
| Workspace text and document updates | Open documents when workspace sync is enabled | Real-time collaborative editing | Extension ↔ collaboration server ↔ participants authorized for session/document | Network transport; server document repository; local recovery journal | Highly sensitive. Define exact scope/exclusions, server persistence/retention, access checks, deletion, backups and user-visible notice. |
| Local recovery journal | Pending document operations | Prevent loss of unacknowledged edits and support export/import | Local extension host; user-selected export destination | VS Code global storage path; v1 JSON plus v2 immutable operation/ACK records | No automatic ACK compaction while windows may be active; define retention and explicit clear/delete UX without losing pending edits. |
| Shared terminal request and command I/O | Participant requests terminal; host grants capability | Optional remote terminal collaboration | Requesting participant, host extension, local agent and host OS terminal | In-memory grants/audit state and local process/terminal runtime; persistence not established | Privileged OS access. Define session cleanup, audit retention, terminal transcript policy (prefer no transcript), and crash/restart handling. |
| Capability grant/audit metadata | Local host approval and authorization | Enforce least privilege and support security review | Host authority, local agent/broker | In-memory registry/audit events in inspected implementation | Establish what survives restart, whether audit events are exported/logged, retention and deletion. |
| Operational logs/errors | Extension output channel and server diagnostics | Troubleshooting and operations | Local user/admin and configured hosting/operator environment | Extension output channel; server logging path requires full audit | Inspect redaction and retention; prohibit tokens, source text, invitation secrets and raw protocol payloads. |
| Infrastructure credentials | Database, Redis, hosting and deployment configuration | Operate server and transport | Deployment environment and infrastructure providers | Environment/deployment secret stores (exact provider configuration not audited) | Inventory providers, region, subprocessors, access, rotation, retention and international transfer. |

## Data-flow summary (provisional)

1. A user creates or joins a session through the VS Code extension. Session credentials are held through VS Code SecretStorage; session metadata is held separately in extension global state.
2. Session authentication is sent to the configured server over HTTP/WebSocket. Production deployment must use HTTPS/WSS; loopback HTTP is for development only.
3. When the user explicitly enables workspace text sharing, opened document updates flow to the server and session participants according to membership/role controls.
4. Participant identity, role and presence metadata flow through server session/presence services and are exposed to the session UI.
5. A separate local host approval is required for shared terminal access. Approved commands run with the host operating-system account permissions; the feature is not a security sandbox.
6. Unacknowledged document operations are persisted locally for recovery and may be exported/imported by explicit user action.

## Unverified boundaries

- Exact database tables, columns, indexes, retention jobs, backup/restore, replicas and deletion propagation.
- Hosting, database, Redis, telemetry, crash reporting, CDN, email and other third-party providers, including processing regions and subprocessors.
- Whether production logs contain identifiers, request metadata, cursor data, invitation material or workspace content.
- Legal basis, controller/processor roles, notices, data-subject request process, incident response and international transfer mechanisms.