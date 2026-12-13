# Collaboration Platform for VS Code

The first VS Code extension for the Collaboration Platform.

## Available now

- Activity Bar container with Sessions and Participants views.
- Create a session and copy the invitation payload (default expiry: 24 hours; server-configurable from 5 minutes to 7 days).
- Join a session from an invitation; expired or revoked invitations are rejected.
- Owner-only invitation rotation with one-time clipboard copy; rotating invalidates the previous invitation.
- Owner-only invitation revocation; existing participants remain connected.
- Short-lived access credentials are renewed proactively through rotating refresh tokens; both secrets are stored in VS Code SecretStorage.
- If renewal becomes unrecoverable, the extension stops reconnect attempts, asks the participant to rejoin, and keeps unsent local document edits in memory for rejoining the same session.
- Leave a session and revoke the local participant's API access.
- Store access tokens in VS Code SecretStorage.
- Authenticated WebSocket connection to the local server.
- Live online participant snapshot and join/leave updates.
- Owner-only participant role management from the Participants view (editor/viewer), backed by the server's authorization checks.
- Manual refresh of participant permissions from the authoritative session API.
- Connection status: connecting, connected, reconnecting, offline.
- Live Sessions summary with participant and role counts, focus/activity counts, and aggregate connection count.
- Screen-reader labels and tooltips for session and participant tree items.
- Brazilian Portuguese localization for extension views, commands, settings, and live session/participant labels; English remains the fallback.
- Bounded exponential reconnect.
- Bounded chunked document-transfer receiver with SHA-256 verification and timeout cleanup.
- Large sync transfer metadata is preserved and transfer completion is verified before Yjs application.
- Workspace text documents synchronize through Yjs, including local edits, remote edits, and large chunked updates.
- Offline local Yjs changes are reconciled against the server state vector after reconnect.
- Viewer participants receive remote text but local edits are reverted.
- Role changes are broadcast live to connected clients across PostgreSQL-backed gateways; the server still revalidates authorization on every realtime operation.
- Basic cursor and selection awareness is shared with a 50 ms debounce and rendered as participant-colored editor decorations.
- Configurable server URL and display name.
- Early shared-terminal pilot: an editor can request a shell, but the host must approve it in a local VS Code modal. The shell runs on the host computer with the host user's normal OS permissions; the selected workspace is only its initial working directory, not a sandbox. The host can close the terminal or use Emergency Stop. Relay currently requires both participants on the same realtime gateway.
- The shared terminal is pipe-based rather than a true PTY. Full-screen TTY applications, reliable resize, and complete Ctrl+C semantics are not supported; avoid detached/background jobs and destructive or sensitive commands.

## Build a VSIX package

From the repository root, install workspace dependencies and run the complete verification-plus-package gate:

```bash
npm install
npm run prepare:vsix
```

This executes foundation validation, all server/persistence and extension tests, extension syntax lint, and then creates the VSIX. For packaging only after separately completing verification, run `npm run package:vsix --workspace collaboration-platform-vscode`. The generated `collaboration-platform.vsix` is written to this directory. Pull requests that change the extension or shared packages also build and upload a 14-day VSIX artifact in GitHub Actions; this is a validation artifact, not a Marketplace publication.

## Start the local server

From the repository root:

```bash
npm install
npm run start --workspace @collaboration-platform/server
```

The server listens on `127.0.0.1:4317` by default. Shared terminal execution is disabled by default; for a controlled pilot only, start the server with `COLLABORATION_TERMINAL_ENABLED=true` after reviewing the security warning below. Shell commands run with the host user's OS permissions and are not sandboxed.

## Try it with two VS Code windows

1. Open `apps/vscode-extension` in VS Code and press `F5`.
2. In the Extension Development Host, open the Collaboration Activity Bar.
3. Run **Collaboration: Start Session**.
4. Share the copied `session-id:invitation-token` with a second development host.
5. Run **Collaboration: Join Session** in the second host.
6. In the owner's Participants view, right-click a participant and choose **Collaboration: Change Participant Role** to switch between editor and viewer.
7. Observe the Participants view and connection status in both windows.
8. As the owner, use **Collaboration: Copy New Invitation** to rotate the invitation and share the new one; the previous invitation stops working.
9. Use **Collaboration: Revoke Invitation** to prevent new participants from joining without disconnecting current participants.

Before any file content is shared, the extension asks for explicit workspace-sharing consent. You can enable or stop sharing later with **Collaboration: Share Workspace Files** and **Collaboration: Stop Sharing Workspace Files**. The extension synchronizes text documents opened from the active workspace using Yjs. It seeds a new shared document from the first editor's existing file when the server document is empty, applies remote edits to VS Code, sends local edits as Yjs updates, and uses chunked transfers for large payloads. On reconnect it compares local state with the server state vector and retries operations the server has not received. Workspace file text, cursor positions, and the first selection are shared. Cursor/selection messages include Yjs-relative anchors so decorations can remain attached to the referenced content through concurrent insertions; line/character coordinates remain a compatibility fallback. Only the first selection is shared. Port forwarding, debugging, and arbitrary remote filesystem access are not implemented. Shared terminal is an early, consent-gated pilot and must be used only with trusted teammates.

## Security notes

- Access tokens are stored with VS Code SecretStorage and sent in the WebSocket Authorization header.
- Tokens are never put in the WebSocket URL.
- Configure the server URL only to a trusted endpoint.
- Workspace text synchronization is opt-in per collaboration session. Declining the prompt keeps presence connected but does not send file content.
- The extension sends workspace-relative document paths, not absolute local paths; document IDs are derived from a SHA-256 hash of the relative path.
- Text transfers are limited to 16 MiB per document update. Binary files and content outside the workspace are not shared.
- The prototype server remains loopback-only. Do not expose it to untrusted networks.
