# Initial Threat Model

## Assets
- Source code and workspace contents.
- Credentials, environment variables, SSH material, and tokens.
- Session identity, invitations, and access grants.
- Terminal and process access.
- Debugger state and forwarded network ports.
- Collaboration history and audit records.

## Trust boundaries
1. Editor extension to local agent.
2. Editor extension to local collaboration server.
3. Local agent to remote control/realtime services.
4. Host participant to invited participants.
5. Cloud deployment to self-hosted deployment.
6. P2P peers and relay infrastructure.

## Primary threats
- Unauthorized session joining or privilege escalation.
- Malicious participant sending commands or crafted protocol messages.
- Accidental exposure of secrets or sensitive files.
- Compromised extension or local agent.
- Replay, session fixation, and stolen invitation tokens.
- Cross-session event leakage.
- WebSocket connection exhaustion, oversized frames, and message flooding.
- Abuse of port forwarding or shared terminals.
- Denial of service through oversized or high-frequency messages.

## Required mitigations before execution features
- Strong identity and short-lived, revocable credentials.
- Server-side authorization for every privileged operation.
- Local consent and capability allowlists.
- Schema validation, size limits, and rate limits.
- No automatic remote shell execution.
- Secret-aware file exclusions and redaction.
- Auditable grants, revocations, and sensitive actions.
- Security tests for cross-session and cross-role access.

## Realtime transport requirements
- Authenticate before accepting a WebSocket into a session room.
- Derive participant identity server-side from a token hash lookup.
- Never place bearer credentials in query strings or log them.
- Enforce frame-size and rate limits.
- Validate each event and restrict event types.
- Scope broadcasts to the authenticated session.
- Clean up presence on close, timeout, revocation, and server shutdown.

## Current pre-alpha limitations

The HTTP server binds only to loopback and uses in-memory state by default on this feature line. The extension stores access tokens using VS Code SecretStorage, but this does not make the overall service production-secure. Do not expose the prototype to a network or use it with sensitive workspaces.
