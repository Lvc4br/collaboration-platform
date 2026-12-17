# Privacy discovery — source-backed inventory

**Review date:** 2026-12-17  
**Branch:** prep/marketplace-package-fixes  
**Scope:** static review of selected VS Code extension and server entry points. This is not a full source audit, runtime verification, DPIA/RIPD, or legal opinion.

## Evidence reviewed

| Area | Source evidence | What the source shows | Review status |
|---|---|---|---|
| Client credentials | apps/vscode-extension/src/extension.js:524-553 | Credentials are read, migrated, stored, and deleted through VS Code context.secrets; legacy token keys are removed after migration. | Positive implementation evidence; migration and platform-at-rest behavior still need tests. |
| Session and consent metadata | extension.js:11-16, 763-773, 992-1023 | Session and workspace-sharing consent are stored in context.globalState; consent is session-scoped and sharing requires a modal prompt. | Implemented behavior; persistence/withdrawal semantics need UX and regression review. |
| Workspace content | extension.js:763-816, 1009-1023 | The extension asks before sharing opened-file text with session participants and has a disable command that flushes local recovery before stopping sync. | Consent flow exists; exact document/file selection, exclusions, and all edge cases require source/test audit. |
| Participant and presence data | extension.js:130-171, 426-453; apps/server/src/realtime.js:230-275 | Participant identifiers, display names, roles, presence state, connection metadata and optional cursor data are represented and broadcast within a session. | Personal-data inventory item; purpose, visibility, minimization and retention require end-to-end verification. |
| Shared terminal | apps/vscode-extension/src/shared-terminal-manager.js:58-76, 211-245 | Local host approval warns that commands run with the host OS account permissions and may access files outside the selected working directory. | Important warning exists; terminal is a high-impact capability and remains a release gate. |
| Capability authorization | apps/vscode-extension/src/local-capability-authority.mjs:51-110, 114-151, 257-389 | Grants require local consent, are scoped to session/participant/capability/resource/actions, expire within one hour, and can be revoked; audit events are recorded in process memory. | Positive design evidence; persistence, audit retention, process restart and cross-boundary enforcement need tests. |
| Capability broker | apps/vscode-extension/src/local-capability-broker.mjs:103-160, 207-255 | Broker checks active grants around agent registration and authorization and revokes grants on failure/participant/session lifecycle. | Source-reviewed; race and restart tests remain required. |
| Server authentication | apps/server/src/realtime.js:35-38 | Bearer token input is parsed and token hashing is used in the realtime path. | Needs full authentication/session-service review and log-redaction tests. |
| Presence lifecycle | apps/server/src/realtime.js:117-168; apps/server/src/runtime.js:61-81 | Presence leases and connection limits are configurable; inspected runtime sets a default 90-second presence lease. | Lease is not a complete retention policy; persisted data and cleanup paths need verification. |
| Local recovery data | apps/vscode-extension/src/document-recovery-store.js:68-80, 294-347, 398-464, 501-629 | Local recovery stores document operation payloads, session/document identifiers and ACK records; per-document pending size is bounded and exports have byte limits. | Sensitive local workspace data; user disclosure, at-rest protection, deletion and backup behavior require review. |

## Observations and limitations

- The inspected credential path uses VS Code SecretStorage rather than ordinary settings/global state.
- Workspace text-sharing consent is explicit and scoped to a session. A user who declines is not automatically opted in by the inspected startup path.
- Shared terminal approval is separate from workspace text consent and warns about OS-level authority. Treat this as privileged code execution, not a sandbox.
- Presence, participant names/identifiers, cursor/activity metadata, session identifiers, invitation credentials, workspace text and recovery payloads are distinct data classes.
- This inventory does not establish legal basis, controller/processor roles, data-subject request process, international transfer status, vendor contracts, privacy notice adequacy, or incident-notification duties.
- Line references are source locations reviewed on the stated branch; repeat the review after relevant code changes.

## Next audit steps

1. Trace session creation/join, invitation issuance/rotation/revocation, refresh, disconnect, leave, and server-side deletion end to end.
2. Inspect all logging, output-channel, error, HTTP, WebSocket, outbox and deployment paths for secrets and personal-data leakage.
3. Trace persistence schemas and cleanup/backup/replica behavior for sessions, participants, presence, documents, invitations and outbox events.
4. Verify local recovery export/import, local deletion, retention disclosure and whether recovery artifacts are included in backup/sync tooling.
5. Add and execute synthetic regression tests for consent defaults/withdrawal, SecretStorage migration, access isolation, redaction, retention and deletion.