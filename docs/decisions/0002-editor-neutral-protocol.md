# ADR 0002: Keep the collaboration protocol editor-neutral

- Status: Accepted
- Date: 2026-11-29

## Context
The first supported editor is VS Code, but long-term support for other editors is a product goal.

## Decision
Define versioned contracts in `packages/protocol`. Editor-specific APIs belong in adapters under `apps/`. Shared packages must not depend on VS Code APIs.

## Consequences
- VS Code can be delivered first without making it the domain model.
- Other editors require their own adapters and capability mapping.
- Protocol compatibility and migration tests become release requirements.
