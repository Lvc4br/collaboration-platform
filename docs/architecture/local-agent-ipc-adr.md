# Local agent IPC and execution boundary

**Status:** A host-approved, pipe-based shared-terminal pilot is implemented on the feature branch. It is not full PTY support or production-ready.

## Context

The collaboration server relays session messages between participants. It must never become an authority to execute commands on a participant's machine. A remote participant may request a local capability, but only the machine that owns the resource can approve it.

The capability package now provides a host-owned in-memory policy authority. This ADR defines how a future local agent can receive grants and operations without exposing a network-reachable control port.

## Decision proposal

### Process topology

- The VS Code extension host is the local user-facing controller.
- A separate agent process is spawned only by the extension host, using a dedicated inherited child-process IPC channel (for example, Node's child-process IPC channel).
- The agent does not listen on TCP, UDP, named pipes, or filesystem sockets. It has no network server and accepts commands only on the inherited IPC channel.
- The parent-child channel is the OS capability proving which process can send agent commands. A random secret in an environment variable, workspace file, or remote message is not an acceptable substitute.
- The parent and child perform a versioned nonce challenge on startup to bind the channel to the expected agent build and process instance. The challenge is defense in depth, not a replacement for the inherited channel's OS isolation.
- If the IPC channel closes, protocol validation fails, or the parent exits, the agent terminates all child operations and discards all grants.

### Message protocol

Every IPC message is a strict versioned envelope with:
- protocol version;
- monotonically increasing sequence number;
- request ID;
- fixed message type;
- bounded payload validated against a per-type schema.

Reject unknown fields, unknown message types, duplicate sequence numbers, oversized payloads, malformed identifiers, and requests outside the active session. Never accept raw grant objects from the network or from an untrusted process.

The initial message types are limited to agent lifecycle, grant registration/revocation, terminal lifecycle, terminal input, and bounded terminal output. Debugger and port-forwarding messages are out of scope until separately threat-modeled.

### Grant authority

- The extension displays a local consent prompt containing the requester, capability, resource, allowed actions, working directory, and expiry.
- Only after the local user approves does the extension send a grant-registration message to the agent.
- The agent creates its own host-owned grant record from the validated IPC message. It does not trust a remote grant ID, JSON grant object, or `localConsent` boolean.
- The agent binds every grant to the current session ID, local host participant ID, grantee participant ID, resource ID, action set, expiry, and revocation state.
- Before every terminal input or other operation, the agent revalidates the grant and the current participant role supplied by the authenticated parent context.
- Grants are in-memory only. Agent restart invalidates all grants; there is no silent restoration from workspace state or disk.

### Terminal execution policy

Terminal sharing is disabled by default. The local host must explicitly start sharing a named terminal and approve the scope. The UI must clearly state that approved participants may send input to the host's local shell and that terminal output can contain secrets.

- Never execute a command directly from a server message.
- A remote terminal-input request is only a request. The extension validates the sender/session and the agent validates the registered grant before writing input.
- The local host can revoke terminal access or emergency-stop the agent at any time.
- Environment variables, credentials, shell history, and terminal input are never written to capability audit logs.
- Terminal output is bounded, backpressured, and limited to the approved session/participants.
- The agent must not inherit the entire extension environment. Construct a minimal environment and an explicit working directory after local approval.
- Do not claim OS sandboxing where none exists. A child process running as the same OS user can still access that user's resources; this limitation must be visible in the consent UI.

The parent IPC client, child-process handshake, strict sequence envelope, agent-side in-memory grant checks, broker synchronization, VS Code terminal request flow, host approval prompt, and bounded pipe-based shell lifecycle are implemented on the feature branch. The agent is connected to the authenticated realtime session and VS Code activation. The implementation is deliberately limited: it does not allocate a true PTY, does not support terminal resize or TTY-dependent full-screen programs, and currently relays terminal messages only among participants on the same realtime gateway. The shell runs with the host user's OS privileges; the workspace-directory grant is not an OS sandbox. Native PTY support and stronger process isolation require separate design and review.

### Revocation and emergency stop

The following events revoke the relevant grant and terminate associated operations:
- local host revocation;
- participant departure;
- editor-to-viewer downgrade;
- session end;
- grant expiry;
- agent protocol or parent-process failure;
- local emergency stop.

Emergency stop is latched. Resuming requires a fresh local confirmation. Revocation must cancel in-flight writes and terminate child processes; marking a grant revoked without stopping the process is insufficient.

### Resource and process controls

Before execution is enabled, the agent must implement:
- maximum number of shared terminals and child processes;
- bounded input/output queues and message sizes;
- process termination deadlines and kill escalation;
- working-directory validation and path traversal protection;
- no automatic shell startup on session join;
- no port exposure or forwarding by default;
- platform-specific process-group cleanup;
- crash recovery that fails closed and never restores grants.

### Audit

The extension and agent emit structured grant-request, approval, denial, use, revoke, and emergency-stop events. Audit payloads contain only fixed reason codes and identifiers. They must not contain terminal input, command text, environment variables, terminal output, source file contents, access tokens, or refresh tokens.

## Consequences

- No remote process can connect to an agent through a listening port.
- The extension remains the only network-facing bridge and must enforce local UI approval before registering a grant.
- A compromised extension host can control its child agent; this is an explicit trust boundary, not something the IPC protocol can eliminate.
- A same-user child process is not a strong OS sandbox. The agent must disclose this and avoid overstating isolation.
- The agent has no authority after parent/IPC loss and discards all in-memory grants.

## Required implementation gates

1. Implement and test the IPC protocol and parent-child lifecycle without enabling shell execution.
2. Integrate `LocalCapabilityAuthority` with the host-only VS Code approval UI.
3. Implement agent-side grant registration and per-operation validation.
4. Threat-model and test forged messages, replay, sequence gaps, oversized payloads, role changes, expiry, revoke/use races, parent death, and agent crash.
5. Select and validate a cross-platform PTY/native dependency strategy and package it reproducibly.
6. Complete two-computer tests for host approval/denial, both-side input/output, role demotion, expiry, process exit, reconnect, and emergency stop.
7. Add true PTY support and cross-gateway terminal relay before claiming Live Share parity. Debugging and port forwarding require separate ADRs and consent scopes.

Until the remaining gates are met, advertise this only as an early, host-approved shared-shell pilot. Do not claim full terminal parity, production readiness, debugger control, or port forwarding.
