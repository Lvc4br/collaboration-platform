# ADR: Optional Diagnostics integration

- **Status:** Accepted for design; implementation and production enablement pending.
- **Date:** 2026-12-22
- **Decision owners:** project maintainers; security/privacy review required before enablement.

## Context

The Collaboration Platform needs technical evidence across its VS Code extension, WebView, collaboration server and persistence components. The owner maintains Lvc4br/Diagnostics, a separate local-first diagnostics Runtime, Supervisor and future Manager.

The upstream Diagnostics repository describes a C ABI and local-first architecture, but labels the ABI experimental, says its IPC protocol is not yet authenticated end-to-end, and currently has no LICENSE file. Its README prohibits collecting credentials, personal data, workspace/document content, screenshots, keystrokes and indiscriminate activity.

## Decision

Integrate only through an internal adapter contract. Diagnostics is optional and cannot become a runtime dependency for core collaboration behavior.

Phase one is limited to an interface, event catalog, configuration/feature flag, no-op implementation and contract tests. Native SDK loading/packaging is a later phase, gated by an immutable upstream artifact, ABI compatibility, license clearance, supported-platform evidence and security review.

## Proposed architecture

    Extension / Server
           |
           v
    Internal Diagnostics Interface
           |
           +---- Disabled / unavailable -> No-op adapter
           |
           +---- Enabled + compatible -> Diagnostics C ABI adapter
                                          |
                                          v
                                  Local Diagnostics Runtime
                                          |
                                   (upstream-managed)
                                          v
                                  Supervisor / journal

Extension and server are separate processes and therefore use separate Runtime instances and data directories. No journal is shared between processes. This decision introduces no privileged service or network upload.

## Event contract

Accept only versioned event codes from a maintained allowlist. Initial fields:
- event schema version;
- component identifier (vscode-extension, webview, server, persistence);
- severity (debug, info, warning, error, fatal);
- stable event code from the project catalog;
- random operation/correlation identifier;
- application and component versions;
- bounded duration and sanitized error category.

Free-form messages and arbitrary context objects are not accepted. Sensitive values are redacted before calling Diagnostics. No workspace/document content, terminal data, credentials, personal identifiers, absolute user paths, raw payloads or unrestricted stack/context are permitted.

## Reliability and lifecycle

- Adapter calls MUST not block the UI thread or critical request path.
- Queue size and event size MUST be bounded; severity-aware loss behavior must be documented.
- Diagnostics exceptions, missing native library, incompatible ABI, disk-full and permission failures MUST degrade to no-op and must not crash the host.
- Flush/shutdown occurs outside the UI thread with a bounded timeout.
- Accepted and Persisted are distinct. Do not claim Supervisor or Manager confirmation unless explicitly exposed and verified by the exact upstream version.
- Feature flag defaults to disabled until all release gates pass.

## Security, privacy and licensing gates

1. Confirm upstream license and redistribution permission. Upstream README states there is no LICENSE file; do not vendor or redistribute the SDK until resolved.
2. Pin an immutable tag/commit and verify artifact checksums; never track upstream main.
3. Confirm ABI version at runtime; fail closed for the integration only, not for collaboration.
4. Threat-model native library boundary, local journal permissions, IPC and crash behavior.
5. Review event allowlist, sanitization, retention, deletion and access controls.
6. Confirm no automatic network transmission and no hidden telemetry.
7. Run adapter contract tests and platform-specific integration tests.
8. Obtain security/privacy review before enabling in a release.

## Consequences

Positive: shared diagnostic vocabulary and structured failure evidence; reuse of a separately maintained diagnostics engine; optional adoption without coupling core availability.

Trade-offs: native ABI and platform packaging add compatibility and supply-chain risk; upstream license and experimental security protocol currently block production distribution; diagnostics records create privacy and retention responsibilities.

## Alternatives considered

- Direct logging only: simplest, but inconsistent across extension/server and harder to correlate.
- Hard dependency on Diagnostics: rejected because upstream ABI and licensing are not production-ready and diagnostics must not impair core availability.
- Remote telemetry service: rejected for this phase because it expands privacy, infrastructure and operational scope.

## Revisit when

Diagnostics publishes an explicit license, stable ABI/release, authenticated IPC and supported platform matrix, and Collaboration Platform has a reviewed adapter with passing contract tests.
