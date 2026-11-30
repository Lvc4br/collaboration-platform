# VS Code cursor and selection awareness

The extension publishes the active editor selection through `document.awareness` after a 50 ms debounce. The payload includes human-readable line/character fallbacks and Yjs relative positions for the cursor, anchor, and active endpoint. Receivers resolve relative positions against their current Yjs document, so concurrent insertions before a collaborator's cursor move the decoration with the referenced content. Awareness is ephemeral collaboration state and is not written to the document journal.

The server stores awareness as ephemeral PostgreSQL leases scoped to a gateway connection, session, participant, and document. A new subscriber receives the authoritative awareness snapshot after its initial document synchronization. Awareness updates and removals are propagated through the shared PostgreSQL notification stream, and each gateway rebuilds the affected document state from active leases rather than trusting notification order. Closing one connection removes only that connection's lease; another active connection for the same participant can remain the selected awareness source. When no active lease remains, the server emits `document.awareness.remove`.

The VS Code extension maps participant IDs to deterministic colors, renders selection ranges and cursor labels as editor decorations, clamps coordinates to the current document bounds, and clears decorations when participants leave or documents close. A gateway that loses its PostgreSQL event stream disconnects its clients and rebuilds document awareness from active leases after recovery; notifications are wake-up signals, not the source of truth.

## Limits

- Only the first VS Code selection is shared.
- Line/character coordinates are retained only as a fallback for older clients; Yjs relative anchors are authoritative when present.
- Awareness remains ephemeral and is not written to the document journal. PostgreSQL presence leases own the lifecycle; expired or removed presence leases cascade-delete associated awareness records.
- No remote scroll position, active editor focus, terminal state, or multi-cursor support is included.
