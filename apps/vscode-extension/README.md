# Collaboration Platform for VS Code

The first VS Code extension shell for the Collaboration Platform.

## Current capabilities

- Dedicated Activity Bar container and Sessions/Participants views.
- Command Palette actions to start or join a session.
- Status bar connection indicator.
- Configurable local server URL and display name.
- Initial SVG icon and visual identity tokens.

## Important pre-alpha note

The extension shell is installable for UI evaluation, but session creation, invitations, participant presence, and realtime document synchronization are not connected yet. Commands explicitly communicate this limitation; they do not pretend to create or join a live session.

## Development

Open this folder in VS Code and press F5 to launch an Extension Development Host. Run npm test and npm run lint from this directory.

The extension uses the VS Code API directly and keeps the collaboration protocol outside editor-specific UI code.