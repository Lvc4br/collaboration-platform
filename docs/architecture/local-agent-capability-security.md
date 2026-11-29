# Local agent capability security model

## Status

The `@collaboration-platform/capabilities` package defines and tests the grant policy model. There is no local agent, terminal execution, filesystem command execution, debugger control, or port-forwarding implementation yet. A grant object is authorization data only; it does not perform an operation.

## Trust model

A remote session owner is not automatically trusted to authorize operations on another participant's machine. Each machine has its own local host participant. The local host must explicitly approve a grant on that machine, and only then may a scoped grant be issued to a remote editor.

Viewers cannot receive execution capabilities. Grants are never delegated by a remote participant.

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

## Audit policy

Capability audit events accept structured IDs, capability/resource identifiers, fixed action names, and enumerated reason codes only. They intentionally reject arbitrary metadata so callers cannot accidentally store shell commands, environment variables, access tokens, or other secrets in audit records.

## Requirements before execution is enabled

1. Implement the local agent as a separate least-privilege process.
2. Require a native local consent interaction for every capability/resource grant.
3. Re-check grants on every terminal input, port connection, debugger action, and filesystem operation.
4. Support immediate local revoke and emergency stop.
5. Audit grant, use, denial, and revoke events without recording command contents or secrets.
6. Add OS-level process isolation and resource limits.
7. Threat-model and test cross-session, cross-role, expiry, replay, and local-agent compromise scenarios.

Until these requirements are implemented and reviewed, the extension must not execute remote commands or expose local ports.
