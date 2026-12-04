# Local agent capability security model

## Status

The `@collaboration-platform/capabilities` package defines and tests the grant policy model and a host-owned in-memory `LocalCapabilityAuthority`. The VS Code extension bundles the same authority source and uses it for an early shared-terminal workflow. The authority accepts only a narrow request shape, resolves the grantee's current role through a trusted local callback, requires a modal approval on the host computer, rechecks role at use time, and supports participant/session revocation plus emergency stop. A separate local agent process, parent IPC client, and `LocalCapabilityBroker` are wired into the VS Code terminal manager on the current feature branch. The agent uses a session/host-bound handshake, strict sequence validation, a private in-memory grant registry, canonical workspace-directory scope, bounded input/output, grant-expiry termination, fail-closed revocation, and emergency stop. It can spawn a pipe-based shell for the explicitly approved workspace directory; it does not provide a true PTY, OS sandbox, arbitrary filesystem API, debugger, or port-forwarding operation. A grant object is authorization data only; it does not perform an operation by itself.

**The low-level grant factory is not an authentication boundary.** Values such as `localConsent: true`, `approvedByParticipantId`, and `grantedByParticipantId` remain caller-supplied assertions when passed directly to `createCapabilityGrant`. They do not prove human approval or local-host identity. The new `LocalCapabilityAuthority` keeps its registry private and does not accept caller-supplied grant objects or consent fields; its trust still depends on the local extension wiring a genuine host-only UI approval callback and a server-backed participant-role resolver. Never pass a remote protocol payload directly to `createCapabilityGrant`, and never treat a grant-shaped JSON object as proof of authorization.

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

Before an agent is implemented, the current authority must be wired to a trusted local consent surface and then extended across a process boundary:
1. The VS Code host must display the exact requester, capability, resource, actions, and expiry in a local confirmation UI. Remote protocol messages may request approval but cannot approve themselves.
2. A host-owned broker must resolve the participant's current server role before prompting and again before issuing a grant.
3. The broker stores grants in its private host-controlled registry. The agent resolves grant IDs against that registry; it does not accept caller-supplied grant objects as authoritative.
4. The separate agent must authenticate its IPC peer and verify the grant's host, session, grantee, resource, action, expiry, and revocation state for every operation.
5. Any persisted or cross-process grant representation must be integrity-protected and bound to the host and session. A random UUID or a JSON shape alone is not an authenticity mechanism.
6. Revocation, session end, participant departure, role downgrade, and emergency stop must invalidate the registry entry and terminate or cancel associated operations.

The current authority's registry is in-memory and scoped to the extension host. The inherited child-process IPC boundary and terminal relay are implemented as a pre-alpha pilot, with remaining production gates documented in [Local agent IPC and execution boundary](./local-agent-ipc-adr.md). The pipe-based shell runs with the host user's OS privileges; workspace scoping is an authorization boundary, not an operating-system sandbox. Do not invent a shared secret embedded in the extension or trust environment variables supplied by a remote peer.

## Audit policy

Capability audit events accept structured IDs, capability/resource identifiers, fixed action names, and enumerated reason codes only. They intentionally reject arbitrary metadata so callers cannot accidentally store shell commands, environment variables, access tokens, or other secrets in audit records.

Audit records must distinguish a request, a locally approved grant, an attempted use, a denial, and a revocation. Do not record terminal input, command contents, environment values, file contents, or credentials.

## Requirements before broader OS capabilities or production use

1. Wire `LocalCapabilityAuthority` into a host-only VS Code consent flow; no remote handler may call approval methods directly.
2. Implement the local agent as a separate least-privilege process.
3. Define and implement authenticated local IPC with OS-appropriate peer/process binding.
4. Re-check grants at every terminal input, port connection, debugger action, and filesystem operation.
5. Support immediate local revoke and emergency stop, including cancellation of in-flight work.
6. Audit grant, use, denial, and revoke events without recording command contents or secrets.
7. Add OS-level process isolation, resource limits, and threat-model tests for forged grants, cross-session and cross-role access, expiry, replay, concurrent revoke/use, host identity spoofing, and local-agent compromise.

Until these requirements are implemented and reviewed, the extension must not execute remote commands or expose local ports.
