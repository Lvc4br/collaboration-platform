# Collaboration Platform for VS Code

The first VS Code extension for the Collaboration Platform.

## Available now

- Dedicated Activity Bar container with Sessions and Participants views.
- Create a session through the local HTTP API.
- Copy the invitation payload to the clipboard.
- Join a session using the owner's invitation payload.
- Leave a session and revoke the local participant's access.
- Store the access token in VS Code SecretStorage, not workspace settings.
- Status bar state and server health check.
- Configurable server URL and display name.

## Start the local server

From the repository root, run:

```bash
npm install
npm run start --workspace @collaboration-platform/server
```

The server listens on 127.0.0.1:4317 by default. The extension setting Collaboration Platform: Server Url can point to another trusted local endpoint.

## Try the extension

Open apps/vscode-extension in VS Code and press F5 to launch an Extension Development Host.

1. Start the local server.
2. In the development host, open the Collaboration Activity Bar view.
3. Run Collaboration: Start Session.
4. Share the copied invitation string with another development host.
5. Run Collaboration: Join Session in the second host.

The current API supports session lifecycle only. Realtime document synchronization, remote cursors, participant fan-out, and reconnect are not implemented yet. Do not expose the prototype server to an untrusted network.

## Security notes

- Access tokens are stored using VS Code SecretStorage.
- Invitation tokens are copied only when creating a session.
- The extension does not implement terminal execution or filesystem sharing.
- Configure the server URL only to a trusted server.
