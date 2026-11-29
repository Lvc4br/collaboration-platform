# Collaborative Document Synchronization — Blueprint (M3)

Status: proposal, not implemented. This blueprint defines the next milestone after authenticated session presence.

## Goal

Provide collaborative editing of shared text documents inside VS Code, with convergence under concurrent edits, reconnect recovery, permission enforcement, and a clear boundary between editor adapters and the collaboration engine.

## Decision candidate: Yjs

Evaluate Yjs as the CRDT foundation rather than inventing a synchronization algorithm. Yjs supports shared types, offline editing, update merging, undo/redo and awareness integrations. Its core is network-agnostic, so our transport and persistence choices remain replaceable.

Adoption is conditional on a prototype, threat review, dependency review, and compatibility test. We must not expose raw Yjs updates as an unrestricted server-side API.

## M3 scope

- Synchronize explicitly shared text documents only; no automatic workspace-wide sharing.
- Bind document IDs to session IDs and canonical workspace-relative paths.
- Keep collaboration transport adapter-independent; VS Code integration is an adapter.
- Synchronize text and document state; defer filesystem writes, terminal, debugger, tasks, and arbitrary execution.
- Provide remote cursors and selections through a separate awareness channel, with validation and throttling.
- Reconnect and reconcile offline edits without silently overwriting local content.
- Handle permissions, document lifecycle, resource limits, and explicit share/unshare actions.

## Proposed layers

1. **Editor adapter** — translate VS Code TextDocument changes to/from a collaboration document. Avoid applying remote edits as local-origin edits to prevent echo loops.
2. **Document engine** — Yjs document, update validation, local state and undo manager.
3. **Protocol** — versioned document messages: open, sync request/response, update, awareness, close and error. Use typed envelopes and runtime validation.
4. **Realtime gateway** — authenticate each connection, authorize every document operation, enforce session membership and permissions, and fan out to peers.
5. **Persistence** — store document updates/snapshots and metadata; never persist awareness/cursors as durable document state.
6. **Recovery** — bounded state-vector/update exchange; retry with backoff; detect stale/incompatible versions and provide safe fallback.

## Security and safety invariants

- Document identity is server-issued or validated; clients cannot join arbitrary room names.
- Every document belongs to one session/workspace sharing scope.
- Permission checks occur on every open, update, awareness and close request.
- Viewer cannot publish document updates. Editor can update only shared documents. Owner controls sharing and membership.
- Reject oversized messages, excessive update rates, malformed payloads, path traversal, and unsupported protocol versions.
- Never share secrets, environment files, private keys, credentials, or excluded paths by default. The initial implementation should require explicit file selection and include a configurable denylist.
- Server must not trust client-supplied participant ID, role, document path, or timestamp.
- Awareness is ephemeral, rate-limited, and treated as untrusted input.
- Socket authorization must be revalidated and revoked when membership/token permissions change.
- Avoid filesystem mutation until a separate reviewed feature is designed.

## Recovery and conflict behavior

CRDT convergence does not guarantee safe filesystem persistence. M3 should initially sync editor buffers only, with an explicit indicator that changes are shared but not remotely written to disk. If a document is reopened with divergent local content, show a recoverable conflict flow; never silently replace a local buffer.

## Incremental delivery

### M3.1 — Spike
- Benchmark and inspect Yjs, protocol compatibility and dependency licensing.
- Demonstrate two clients editing concurrently and convergence.
- Prototype VS Code TextDocument integration and echo-loop prevention.
- Test offline edit/reconnect and document lifecycle.
- Document memory and message-size ceilings.

### M3.2 — Protocol and server
- Add typed document protocol and validators.
- Add document/session binding, authorization, rate limits and server fan-out.
- Add persistence interface and in-memory implementation.
- Tests for unauthorized document access, cross-session isolation, malformed updates and reconnect.

### M3.3 — Extension integration
- Explicit document sharing UI and lifecycle.
- Remote edits, cursors and selections.
- Status and reconnect UX; safe failure handling.

### M3.4 — Durability and hardening
- Snapshot/update persistence and recovery.
- Revalidation/revocation, resource limits, soak tests and security review.
- PostgreSQL adapter integration tests and distributed architecture evaluation.

## Acceptance criteria

- Two or more participants can concurrently edit the same shared text and converge.
- Reconnect restores document state and merges permitted offline edits.
- Cross-session and viewer write attempts are rejected server-side.
- Document state survives restart only once durable persistence is implemented and tested.
- No unshared files, terminals, workspace tasks or arbitrary commands are transmitted.
- Automated tests cover lifecycle, authorization, convergence, reconnection and resource abuse.

## Out of scope

Shared terminals, remote filesystem, code execution, debugger, tasks, workspace-wide auto-sharing, multi-region scaling, and E2E encryption are not part of M3. These require independent threat models and product decisions.
