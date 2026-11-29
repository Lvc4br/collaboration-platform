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
2. Local agent to remote control/realtime services.
3. Host participant to invited participants.
4. Cloud deployment to self-hosted deployment.
5. P2P peers and relay infrastructure.

## Primary threats
- Unauthorized session joining or privilege escalation.
- Malicious participant sending commands or crafted protocol messages.
- Accidental exposure of secrets or sensitive files.
- Compromised extension or local agent.
- Replay, session fixation, and stolen invitation tokens.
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

## Current local API limitations
The initial API binds only to loopback, uses in-memory state, and returns bearer secrets once. It is a development prototype, not a production security boundary. Do not expose it to a network or use it with sensitive workspaces.
