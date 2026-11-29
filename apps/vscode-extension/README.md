# Collaboration Platform for VS Code

The first VS Code extension for the Collaboration Platform.

## Available now

- Activity Bar container with Sessions and Participants views.
- Create a session and copy the invitation payload.
- Join a session from an invitation.
- Leave a session and revoke the local participant's API access.
- Store access tokens in VS Code SecretStorage.
- Authenticated WebSocket connection to the local server.
- Live online participant snapshot and join/leave updates.
- Connection status: connecting, connected, reconnecting, offline.
- Bounded exponential reconnect.
- Bounded chunked document-transfer receiver with SHA-256 verification and timeout cleanup.
- Large sync transfer metadata is preserved and transfer completion is reported in the Collaboration Platform Output channel.
- Configurable server URL and display name.

## Start the local server

From the repository root:

```bash
npm install
npm run start --workspace @collaboration-platform/server
```

The server listens on `127.0.0.1:4317` by default.

## Try it with two VS Code windows

1. Open `apps/vscode-extension` in VS Code and press `F5`.
2. In the Extension Development Host, open the Collaboration Activity Bar.
3. Run **Collaboration: Start Session**.
4. Share the copied `session-id:invitation-token` with a second development host.
5. Run **Collaboration: Join Session** in the second host.
6. Observe the Participants view and connection status in both windows.

The extension can now receive and verify chunked document-transfer payloads from the server, including large initial-sync and incremental-sync responses. Completed transfers are currently reported in the Collaboration Platform Output channel; the Yjs-to-TextDocument bridge is not implemented yet. Editor buffers, cursors, selections, terminals, and file systems are not synchronized at this stage.

## Security notes

- Access tokens are stored with VS Code SecretStorage and sent in the WebSocket Authorization header.
- Tokens are never put in the WebSocket URL.
- Configure the server URL only to a trusted endpoint.
- The prototype server remains loopback-only. Do not expose it to untrusted networks.
