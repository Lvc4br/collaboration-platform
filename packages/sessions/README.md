# @collaboration-platform/sessions

Pure domain operations for session lifecycle and participant authorization.

## Current rules

- The creator becomes the session owner.
- New participants join as viewers by default.
- Only the owner can promote a participant to editor or viewer.
- The owner role cannot be reassigned through the current API.
- When the owner leaves, the session closes and remaining participants are removed.
- Unknown actions are denied by default.

These are domain rules, not a replacement for server-side authentication. The server must derive the actor identity from an authenticated connection and must never trust a client-supplied actor ID.
