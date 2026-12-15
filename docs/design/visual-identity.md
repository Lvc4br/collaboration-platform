# Visual Identity — Initial Direction

Status: provisional identity system. The commercial product name has not been selected; `collaboration-platform` remains a development codename.

## Brand idea

A developer collaboration network: code symbols connected by a shared node. The mark should communicate programming, connection, and synchronized teamwork without resembling a specific competitor's logo.

## Initial palette

| Token | Hex | Intended use |
|---|---|---|
| Collaboration Cyan | `#00D7E8` | Presence, active connection, highlights |
| Signal Blue | `#1677FF` | Primary interactive accent |
| Network Violet | `#713BFF` | Secondary accent and identity gradient |
| Graphite | `#101525` | Dark surfaces and backgrounds |

Use VS Code theme variables for extension surfaces rather than hardcoding large blocks of background colors. Accent colors should remain legible in light and dark themes.

## Icon

The first implementation is `apps/vscode-extension/resources/collaboration.svg`. It combines bracket-like code geometry, a central connection node, and vertical endpoints. This is a prototype mark, not a final trademark.

## VS Code experience

Activity Bar container: Collaboration.

Views:
- Sessions: current session state and lifecycle actions.
- Participants: presence and participant roles.

Commands:
- Collaboration: Start Session
- Collaboration: Join Session
- Collaboration: Leave Session
- Collaboration: Refresh
- Collaboration: Open Settings

Status bar:
- Offline / connecting / connected / reconnecting states are the intended lifecycle.
- The current implementation only distinguishes active local session metadata from offline; realtime connection state is not implemented yet.

## UI principles

- Native VS Code layout and theme compatibility.
- Compact, information-dense views.
- Clear connection and permission states.
- Avoid false green/success states when a server operation has not completed.
- Use explicit confirmation for sensitive actions.
- Accessibility: keyboard navigation, screen-reader labels, sufficient contrast.
- No commercial name or final logo lockup until naming is approved.

## Next design work

- Design empty, loading, connecting, connected, reconnecting, and error states.
- Participant rows with role and presence.
- Session summary with host/guest distinction.
- Permission controls and invitation flow.
- Light/dark theme review and icon legibility at 16px.
- Prepare a final icon set and VSIX assets after the brand name is selected.
