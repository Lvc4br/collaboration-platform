# ADR 0003: VS Code extension shell

- Status: Accepted
- Date: 2026-11-29

## Context

The product needs a visible, installable VS Code presence without coupling its collaboration domain to the editor API.

## Decision

Create a dedicated apps/vscode-extension package using the VS Code extension manifest and API. The first shell contributes an Activity Bar container, Sessions and Participants views, command-palette actions, a status-bar indicator, and a compact SVG identity mark.

The UI is intentionally honest about backend readiness: start/join commands collect the minimum input but explain that live transport is not integrated yet. No fake session state or local-only imitation is presented as a real collaboration session.

## Consequences

- The extension can be launched in an Extension Development Host for visual review.
- The editor adapter remains separate from protocol, session, and persistence packages.
- The realtime client can be integrated later behind a dedicated adapter.
- The SVG is a first-pass product mark and may evolve after brand naming.