# Realtime Transport Design

Status: authenticated WebSocket transport, session presence, Yjs text synchronization, bounded chunked transfer, and document-scoped cursor/selection awareness are implemented in the current draft PR chain.

## Transport and authentication

- WebSocket endpoint: `/v1/realtime`.
- Bearer token is sent in the HTTP Upgrade `Authorization` header, never in the URL.
- The server hashes the supplied token and resolves the session/participant through the repository before upgrading.
- Connections are scoped to an authenticated session and participant.
- Message payloads are bounded; binary frames are rejected.
- The server sends heartbeat pings and terminates unresponsive peers.

## Session presence

- `session.snapshot` provides the authoritative online participant list.
- `session.join` and `session.leave` are emitted when a participant's first connection joins or last connection leaves.
- Multiple connections for the same participant are reference-counted.
- `presence.update` relays the allowlisted active/idle/focused state.

## Shared workspace text

- Workspace text sharing is opt-in per session and restricted to opened file documents inside the active workspace.
- Sensitive directories and common secret/credential filenames are excluded.
- Document IDs are derived from workspace-relative paths; absolute paths are not transmitted.
- Yjs updates are validated against a temporary document and persisted before the live replica is mutated or peers are notified.
- Normal updates use bounded single-frame messages; large updates use the 16 MiB/48 KiB chunked transfer protocol with SHA-256 verification.
- Viewer participants receive updates but cannot modify shared documents.
- The extension reconciles local Yjs state against the server state vector after reconnect.

## Cursor and selection awareness

- `document.awareness` is scoped to a document subscription and is not persisted.
- The extension publishes the active cursor and, when non-empty, the current selection after a short debounce.
- The server derives participant identity and display name from the authenticated session; clients cannot choose another sender identity.
- Current subscribers receive awareness updates; newly opened subscribers receive the latest awareness state for that document.
- Closing the document or disconnecting the participant clears their awareness and broadcasts an inactive state.
- Remote cursors and selections are rendered using VS Code decorations. The participant's name is shown in the decoration hover text.
- Awareness coordinates are advisory UI state, not authorization inputs or document mutations.

## Current boundaries

- Presence and awareness are in-memory and single-process; no Redis/multi-instance fan-out or distributed presence exists.
- Cursor and selection updates are transient; they are not persisted or replayed after a gateway restart.
- The VS Code integration currently synchronizes text buffers only. Terminals, port forwarding, voice, binary files, and arbitrary filesystem access are not implemented.
- Large initial sync is supported through chunked transfer, but transfer resume across reconnects is not.
- Remote text changes currently replace the full VS Code document text; minimal edits and cursor-preserving merge behavior are future refinements.
- Token revocation for already-open WebSocket connections still needs explicit active-connection invalidation.
- Workspace-sharing consent is local to each VS Code installation/session; a future server-side policy may be needed for organizations.

## Next milestones

1. Add robust token revocation and session-wide connection invalidation.
2. Add multi-instance fan-out and distributed presence/awareness.
3. Add terminal sharing behind explicit per-session consent and command-level safety controls.
4. Add port forwarding with strict host/port allowlists and explicit user approval.
5. Improve editor reconciliation with minimal edits, cursor preservation, and conflict-focused UX.
