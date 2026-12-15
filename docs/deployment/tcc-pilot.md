# TCC pilot deployment and acceptance guide

**Status:** Pilot instructions for the pre-alpha collaboration core. Use only after the credential, invitation, and VS Code extension PR chain has been reviewed and integrated into a tested release. Do not deploy from an unreviewed draft branch.

This guide targets a small ETEC TCC team using the VS Code extension for shared code editing. It does not describe a production multi-tenant service.

## What the pilot supports

- Owner-created collaboration sessions and invitation-based joining.
- Simultaneous editing of shared open documents using Yjs.
- Participant list, owner/editor/viewer roles, cursor and selection awareness.
- Explicit host consent before sharing open files.
- Reconnect and offline document-update reconciliation.
- Owner invitation rotation/revocation and finite invitation expiry.
- PostgreSQL persistence and HTTPS through the supplied Caddy overlay.

Not available in this pilot: full PTY terminal parity, interactive full-screen terminal applications, terminal resize, debugging, port forwarding, P2P relay, account identity, SSO, organizations, browser dashboard, and public SDK. Shared shell commands execute on the host computer only after a local approval prompt; the relay is currently limited to participants on the same realtime gateway.

## 1. Server prerequisites

- A Linux VPS or host with Docker Engine and the Docker Compose plugin.
- A domain name with an A/AAAA record pointing to the host.
- Inbound TCP ports 80 and 443; UDP 443 is optional for HTTP/3.
- A current tested release containing the server credential lifecycle and compatible VS Code client.

Do not publish PostgreSQL or the application port directly to the internet. The supplied Compose stack binds the application to host loopback and exposes only Caddy.

## 2. Configure the server

From the repository root, run:

    cp .env.example .env
    node scripts/init-selfhost-secrets.mjs

Edit .env and set COLLABORATION_DOMAIN to the DNS name that points to this host. Keep the generated secrets/ files private; never commit them or paste them into chat.

The defaults are intentionally conservative:

- Invitation lifetime: 24 hours.
- Refresh-family inactivity lifetime: 30 days.
- Refresh-family absolute lifetime: 90 days.
- COLLABORATION_CREDENTIAL_REFRESH_ENABLED=false during the compatibility rollout.
- Short access-token lifetime: 10 minutes, enforced only after the compatible extension is deployed to every participant and the flag is explicitly enabled.

Do not expose DATABASE_URL, database passwords, access tokens, refresh tokens, or invitation tokens in logs, screenshots, source control, or shared files.

## 3. Start HTTPS deployment

After confirming DNS and firewall configuration, run:

    docker compose --env-file .env -f compose.yaml -f compose.proxy.yaml up -d --build
    docker compose ps
    docker compose logs -f server

Verify application liveness and dependency readiness over HTTPS:

    curl -fsS https://your-domain.example/health
    curl -fsS https://your-domain.example/ready

The /health endpoint confirms that the process is responding. Use /ready to confirm PostgreSQL is reachable before accepting collaboration traffic; it returns HTTP 503 while the database probe fails.

The application container is reachable from Caddy on the private Compose network. Keep port 4317 private. PostgreSQL has no published host port.

For backup and restore, follow the Self-hosted Docker deployment guide and the database backup/restore procedure linked there.

## 4. Install the VS Code extension

The extension is distributed as a VSIX CI artifact during the pilot; it is not yet a Marketplace release.

1. Open the repository's GitHub Actions page.
2. Select the successful workflow run for the exact release commit.
3. Download the collaboration-platform-vsix artifact and extract the VSIX file.
4. In VS Code, open Extensions, choose Install from VSIX..., and select the file.
5. Repeat on every participant's computer using the same tested VSIX version.

Set these VS Code settings:

- collaborationPlatform.serverUrl: https://your-domain.example
- collaborationPlatform.displayName: a name the other participants can recognize.

Remote HTTP URLs are rejected. Plain HTTP is allowed only for localhost/loopback development.

## 5. Create and join a TCC session

On the host computer:

1. Open the project folder in VS Code.
2. Run Collaboration: Start Session.
3. Use the Sessions and Participants views to inspect the active session.
4. Run Collaboration: Copy New Invitation and send the invitation only to intended TCC teammates through a private channel.
5. Open the files the team will work on.
6. Run Collaboration: Share Workspace Files and approve the sharing prompt. Only open documents are shared; sensitive paths remain excluded.

On each participant computer:

1. Open the same project folder or a compatible local checkout in VS Code.
2. Confirm the server URL and display name.
3. Run Collaboration: Join Session and enter the invitation token.
4. Open the shared document and verify that remote edits, cursors, and selections appear.
5. Do not forward the invitation token to anyone outside the TCC team.

The session owner can change a participant between editor and viewer. Viewers must remain read-only. The owner can rotate or revoke an invitation; the previous token must stop working after rotation/revocation.

### Shared terminal pilot

1. An editor runs **Request Shared Terminal**.
2. The owner sees a modal prompt showing the participant and the exact workspace directory. The owner must approve locally; a remote participant cannot approve on the host's behalf.
3. After approval, both computers open a shared terminal view. Input from either side is sent to the shell running on the owner's computer.
4. The owner can close the host terminal or run **Emergency Stop Shared Terminals** to terminate active shared shells and revoke their grants.

The shell runs with the host user's normal operating-system permissions and can access files outside the initial workspace directory. The workspace path is not a filesystem sandbox. Use this only with teammates the host trusts and for simple TCC development commands. The terminal is pipe-based, not a true PTY; do not use full-screen terminal applications, detached/background jobs, destructive commands, or sensitive production operations.

## 6. Two-computer acceptance test

Run this checklist before relying on the platform for TCC work. Use two different computers and, ideally, two different networks.

- [ ] Both computers connect to the same HTTPS server.
- [ ] Owner creates a session and a second participant joins with the invitation.
- [ ] Both participants appear in the Participants view with correct roles.
- [ ] Host explicitly approves sharing an open source file.
- [ ] An edit made on computer A appears on computer B.
- [ ] An edit made on computer B appears on computer A.
- [ ] Cursors and selections are visible and associated with the correct participant.
- [ ] A viewer cannot edit the shared document.
- [ ] Owner changes a participant to viewer; the permission change takes effect without reconnecting.
- [ ] Owner changes the participant back to editor; editing resumes.
- [ ] One computer disconnects and reconnects; shared document state converges without losing acknowledged edits.
- [ ] A participant leaves; their presence disappears and their credentials are revoked.
- [ ] Owner rotates the invitation; the old invitation is rejected and the new one works.
- [ ] Owner revokes an invitation; it can no longer be used to join.
- [ ] Owner ends the session; connected participants are notified and the session cannot be rejoined.
- [ ] Sensitive paths and files not explicitly shared remain unavailable to other participants.
- [ ] An editor requests a shared terminal and the host sees a local approval prompt naming the participant and workspace directory.
- [ ] Host denial prevents shell creation and returns a denial to the requester.
- [ ] Host approval creates a shell scoped to the approved workspace directory; both host and editor can see output.
- [ ] A simple command entered by the editor appears in the host shell and its output appears on both computers.
- [ ] A simple command entered by the host appears in the editor's shared terminal.
- [ ] A viewer cannot request a shared terminal.
- [ ] Demoting the editor to viewer closes the shell and revokes the grant.
- [ ] Closing the terminal on either computer closes the host shell and the remote view.
- [ ] Grant expiry terminates the host shell.

Record the tested extension version, server commit, operating systems, network conditions, and any failure. Do not mark a failed item as passed because CI is green; this checklist validates the real multi-computer workflow.

## 7. Credential migration and rollout

Migration 010 invalidates legacy access tokens. Existing participants must rejoin after the migration. Existing invitation rows receive expiry based on their original creation time plus the configured default; old invitations may already be expired. If no valid invitation remains, create a new session and share a new invitation.

Keep COLLABORATION_CREDENTIAL_REFRESH_ENABLED=false until all participant computers run the compatible extension version. After that, an operator may set it to true and recreate the server container. The extension stores the access/refresh pair in VS Code SecretStorage and renews access credentials automatically.

## 8. Known limitations and safe-use rules

- The platform is pre-alpha. Keep a normal Git remote and commit frequently; do not use a collaboration session as the only copy of TCC work.
- The server uses invitation bearer credentials, not personal accounts. Treat invitations as passwords.
- Shared terminal is an early pipe-based pilot, not a true PTY. The workspace path is only the shell's initial working directory, not an OS-enforced filesystem boundary. Full-screen tools such as editors or process monitors that require a TTY, terminal resize, and some interactive programs are unsupported. Avoid detached/background processes and long-running jobs; process-tree cleanup is platform-dependent. Do not use it for destructive commands or sensitive production operations.
- Terminal relay currently requires participants to connect through the same realtime gateway; multi-gateway terminal relay is not implemented.
- Debugging and port forwarding are not available. Do not improvise them through protocol messages or remote shell scripts.
- The pilot does not provide a browser dashboard, SSO, organization controls, or a Marketplace update channel.
- If the extension reports that credentials cannot be renewed, rejoin using a current invitation. Preserve local work and commit it before reconnecting.
- Keep PostgreSQL backups and test restore before the TCC deadline.
- Do not share production secrets, private keys, .env files, database credentials, or personal data.

## Troubleshooting

| Symptom | Check |
|---|---|
| Extension cannot connect | Confirm the HTTPS health endpoint, DNS, firewall ports 80/443, and Caddy logs. |
| Remote HTTP URL rejected | Use HTTPS; only localhost/loopback may use HTTP. |
| Invitation rejected | It may have expired or been rotated/revoked; ask the owner for a current invitation. |
| Document does not appear | The host must open it and explicitly approve workspace-file sharing. |
| Viewer cannot edit | This is expected; the owner must change the role to editor. |
| Reconnect fails after migration | Rejoin with a current invitation; migration 010 invalidates old access tokens. |
| Cursor or document state seems stale | Reconnect both participants, verify both use the same tested extension version, and preserve local edits before retrying. |
