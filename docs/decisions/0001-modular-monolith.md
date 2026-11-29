# ADR 0001: Start with a modular monolith

- Status: Accepted
- Date: 2026-11-29

## Context
The product spans sessions, identity, realtime collaboration, editor integration, and local execution. Splitting these domains into independently deployed services before their boundaries and traffic patterns are understood would add operational complexity.

## Decision
Begin with a modular backend and independently testable packages. Define explicit interfaces between control, realtime, and execution domains. Extract services only when scaling, fault isolation, deployment independence, or security boundaries justify it.

## Consequences
- Faster initial development and simpler local setup.
- Clear module boundaries remain mandatory.
- Deployment and data ownership must be documented before service extraction.
