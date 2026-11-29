# VS Code cursor and selection awareness

The extension publishes the active editor selection through `document.awareness` after a 50 ms debounce. The payload includes human-readable line/character fallbacks and Yjs relative positions for the cursor, anchor, and active endpoint. Receivers resolve relative positions against their current Yjs document, so concurrent insertions before a collaborator's cursor move the decoration with the referenced content. Awareness is ephemeral collaboration state and is not written to the document journal.

The server stores the latest awareness state per participant and document while that participant has at least one subscribed connection. A new subscriber receives the current awareness snapshot after its initial document synchronization. When the last connection for a participant closes a document, the server emits `document.awareness.remove` and deletes that state.

The VS Code extension maps participant IDs to deterministic colors, renders selection ranges and cursor labels as editor decorations, clamps coordinates to the current document bounds, and clears decorations when participants leave or documents close.

## Limits

- Only the first VS Code selection is shared.
- Line/character coordinates are retained only as a fallback for older clients; Yjs relative anchors are authoritative when present.
- Awareness is in-memory and scoped to the current realtime gateway; it is not durable and is not distributed across server instances.
- No remote scroll position, active editor focus, terminal state, or multi-cursor support is included.
