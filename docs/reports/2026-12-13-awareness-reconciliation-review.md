# Awareness lease notification audit — 2026-12-13

## Finding

The PostgreSQL implementation already handles awareness removal across gateways:

- Migration 006 defines a foreign key from awareness rows to presence leases with `ON DELETE CASCADE`.
- The same migration installs a statement-level `AFTER DELETE` trigger on `collaboration_document_awareness_leases`.
- That trigger publishes `collaboration_awareness_events` notifications containing the session, document, participant, and gateway identifiers.
- Therefore, both explicit awareness deletion and awareness rows removed by presence-lease cascades notify subscribed gateways transactionally.
- The in-memory repository publishes equivalent awareness events when awareness is removed directly or through lease cleanup.

## Decision

No additional PostgreSQL notification or gateway-wide awareness refresh was added. An application-level duplicate notification would double-deliver events, while refreshing every cached document on every presence change would add avoidable database reads. The redundant fallback implementation and its test were removed after reviewing the migration trigger.

## Verification

Static inspection covered migration 006, PostgreSQL `removeAwareness`, the Postgres notification subscriber, and in-memory cleanup behavior.

No live PostgreSQL test, full test suite, build, multi-gateway acceptance test, or deployment was run. CI resource limitations remain in effect.

## Remaining validation

- Confirm the trigger and cascade behavior against a real PostgreSQL instance.
- Verify two independent gateways receive and apply the same awareness-removal event under normal disconnect, lease expiry, and gateway shutdown.
