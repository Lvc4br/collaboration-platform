# Local agent capability security model

## Status

The `@collaboration-platform/capabilities` package defines and tests the grant policy model. There is no local agent, terminal execution, filesystem command execution, debugger control, or port-forwarding implementation yet. A grant object is authorization data only; it does not perform an operation.

**The current package is not an authentication boundary.** Values such as `localConsent: true`, `approvedByParticipantId`, and `grantedByParticipantId` are caller-supplied assertions. They make the policy model testable, but they do not prove that a human approved anything or that the caller is running on the local host. Never pass a remote protocol payload directly to `createCapabilityGrant`, and never treat a grant-shaped JSON object as proof of authorization.

## Trust model

A remote session owner is not automatically trusted to authorize operations on another participant's machine. Each machine has its own local host participant. The local host must explicitly approve a grant on that machine, and only then may a scoped grant be issued to a remote editor.

Viewers cannot receive execution capabilities. Grants are never delegated by a remote participant.

The local machine is the authority for its own resources. The server may relay a capability request, but it cannot manufacture local consent. A remote participant's role, session ownership, or UI confirmation on another machine is not a substitute for approval by the resource-owning host.

## Grant properties

Every grant binds:
- session ID;
- local host participant ID;
- grantee participant ID and editor role;
- one capability and one resource ID;
- an explicit list of allowed actions;
- local-host consent identity;
- issue time and expiry (maximum one hour);
- active/revoked state.

Supported policy namespaces are:
- `workspace.file`: read/write;
- `terminal.session`: start, input, resize, read output, terminate;
- `port.forward`: open, connect, disconnect, close;
- `debug.session`: attach, inspect, pause, continue, step, detach;
- `process.inspect`: list and inspect.

The grant model does not include arbitrary shell-command strings or unrestricted capability wildcards.

## Authorization and revocation

Every capability action must match the grant's session, participant, capability, resource, and action. Expired and revoked grants are denied. Only the local host can revoke a grant.

The maximum one-hour TTL is a domain default, not a substitute for revocation. A future local agent must re-check authorization at the operation boundary, not merely when a connection is established.

Before an agent is implemented, the grant lifecycle needs a trusted local authority:
1. A native local consent UI (or another OS-authenticated local interaction) produces an approval event that remote protocol messages cannot forge.
2. A host-owned broker validates the local OS identity and the active session/participant state before creating a grant.
3. The broker stores grants in a host-controlled registry. The agent resolves grant IDs against that registry; it does not accept caller-supplied grant objects as authoritative.
4. The agent authenticates its IPC peer and verifies the grant's host, session, grantee, resource, action, expiry, and revocation state for every operation.
5. Any persisted or cross-process grant representation must be integrity-protected and bound to the host and session. A random UUID or a JSON shape alone is not an authenticity mechanism.
6. Revocation, session end, participant departure, role downgrade, and emergency stop must invalidate the registry entry and terminate or cancel associated operations.

The exact IPC authentication and integrity mechanism must be selected per supported operating system and threat model before implementation. Do not invent a shared secret embedded in the extension or trust environment variables supplied by a remote peer.

## Audit policy

Capability audit events accept structured IDs, capability/resource identifiers, fixed action names, and enumerated reason codes only. They intentionally reject arbitrary metadata so callers cannot accidentally store shell commands, environment variables, access tokens, or other secrets in audit records.

Audit records must distinguish a request, a locally approved grant, an attempted use, a denial, and a revocation. Do not record terminal input, command contents, environment values, file contents, or credentials.

## Requirements before execution is enabled

1. Implement the local agent as a separate least-privilege process.
2. Implement the trusted local consent and host-owned grant authority described above.
3. Re-check grants at every terminal input, port connection, debugger action, and filesystem operation.
4. Support immediate local revoke and emergency stop, including cancellation of in-flight work.
5. Audit grant, use, denial, and revoke events without recording command contents or secrets.
6. Add OS-level process isolation, resource limits, and authenticated local IPC.
7. Threat-model and test forged grants, cross-session and cross-role access, expiry, replay, concurrent revoke/use, host identity spoofing, and local-agent compromise.

Until these requirements are implemented and reviewed, the extension must not execute remote commands or expose local ports.
