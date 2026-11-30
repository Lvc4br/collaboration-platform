# VS Code cursor and selection awareness

The extension publishes the active editor selection through `document.awareness` after a 50 ms debounce. The payload includes human-readable line/character fallbacks and Yjs relative positions for the cursor, anchor, and active endpoint. Receivers resolve relative positions against their current Yjs document, so concurrent insertions before a collaborator's cursor move the decoration with the referenced content. Awareness is ephemeral collaboration state and is not written to the document journal.

The server stores awareness per connection and document in a short-lived lease tied to the participant's active presence lease. A new subscriber receives the latest state per participant after its initial document synchronization. When one of several connections closes a document, the latest state from the remaining connection is retained; when the last connection closes it, the server emits `document.awareness.remove` across gateways.

The VS Code extension maps participant IDs to deterministic colors, renders selection ranges and cursor labels as editor decorations, clamps coordinates to the current document bounds, and clears decorations when participants leave or documents close.

## Limits

- Only the first VS Code selection is shared.
- Line/character coordinates are retained only as a fallback for older clients; Yjs relative anchors are authoritative when present.
- Awareness remains ephemeral and is not written to the document journal. Per-connection PostgreSQL awareness leases and notifications provide cross-gateway cursor/selection snapshots and updates; deleting or expiring the parent presence lease removes its awareness state.
- No remote scroll position, active editor focus, terminal state, or multi-cursor support is included.
