# Engineering Governance, Quality and Secure Development Policy

**Status:** mandatory engineering baseline  
**Applies to:** VS Code extension, WebView, collaboration server, protocol, persistence, infrastructure, build and release artifacts.

Normative language: MUST/SHALL = mandatory; SHOULD = expected unless a documented exception is approved; MAY = optional. This framework does not claim certification, conformity or legal compliance. Licensed official standards must be reviewed before formal conformity claims.

## 1. Governance and lifecycle

Every material change MUST have a problem statement, scope, owner, acceptance criteria, impact analysis (client/server/protocol/persistence/privacy/security/operations), linked issue or decision record, appropriate tests, review evidence and documentation. Follow Discover → Specify → Design → Implement → Verify → Review → Release → Operate → Improve. A commit alone does not mean work is complete.

Record lasting architectural choices as ADRs, including alternatives, consequences, rollback and status. Requirements and risks MUST map to tests or explicitly accepted residual risks.

## 2. Version control and change management

- Protect main; no direct commits. Use focused feature/fix branches and reviewed pull requests.
- Use Conventional Commits: feat, fix, docs, test, refactor, build, ci, perf, security, chore; add a meaningful scope.
- PRs describe behavior, risks, migration/rollback, commands and actual test results. Never claim checks that were not run.
- Use Semantic Versioning for published interfaces and artifacts: MAJOR incompatible changes, MINOR backward-compatible features, PATCH backward-compatible fixes. Use prerelease identifiers such as 0.4.0-rc.1.
- Maintain a changelog with Added, Changed, Deprecated, Removed, Fixed and Security sections as applicable.
- Version public APIs, protocol, extension settings, persisted schemas and diagnostics event contracts independently where compatibility differs.
- Database migrations are ordered and immutable. Document forward compatibility, rollback limitations and data-loss risks. Prefer expand/migrate/contract for rolling deployments.
- Commit dependency lockfiles. Pin direct dependencies, review transitive changes and document supported Node, VS Code, OS, database and runtime versions.
- Releases SHOULD be tagged and reproducible from a reviewed commit, with checksums and provenance. Sign executable installers/binaries before distribution.
- Do not rewrite shared history or merge stacked branches out of dependency order.

## 3. Quality engineering

Use layered, risk-based gates:
1. Formatting, static validation and lint.
2. Unit tests for business rules and edge cases.
3. Integration tests for database, transport, authentication and cross-process behavior.
4. Contract tests for client/server/protocol compatibility.
5. End-to-end tests for critical journeys and recovery.
6. Regression tests for every corrected defect.
7. Performance, resource, resilience and accessibility checks where relevant.
8. Release-candidate verification on the supported platform matrix.

Tests MUST be deterministic, isolated, use synthetic data and clean up resources. Test concurrency, retries, timeouts, partial failure, duplicate delivery, process restart and clock boundaries in distributed workflows. A skipped test is not a pass. CI evidence applies only to the jobs and exact commit executed.

Do not release with unresolved critical/high defects unless a designated owner approves and documents residual risk and user impact. Track escaped defects, critical-behavior coverage, flaky tests, recovery success, performance budgets and dependency exposure.

## 4. Secure development baseline

- Threat-model trust boundaries, assets, actors, abuse cases and mitigations before material security-sensitive features.
- Enforce authorization server-side and at every capability boundary; UI hiding is not authorization.
- Apply least privilege, secure defaults, explicit consent for sensitive capabilities and deny-by-default access.
- Validate inputs at boundaries, encode outputs, parameterize SQL and constrain file/path operations.
- Protect secrets with platform secret stores. Never commit, log, fixture or expose real credentials.
- Require TLS for remote connections; loopback-only exceptions must be explicit and validated.
- Define data classification, minimization, purpose, retention, deletion, access and backup rules.
- Redact tokens, invitations, refresh credentials, workspace source, file contents, personal data and raw payloads from logs/diagnostics.
- Review dependencies, licenses, provenance, vulnerabilities and supply-chain changes.
- Maintain vulnerability intake, triage, remediation, disclosure and security-release procedures.
- Audit security-sensitive actions without recording secrets or sensitive payloads.
- Use reviewed cryptographic libraries and documented key lifecycle; never invent primitives.

Security verification MUST include abuse cases, authorization tests, negative tests and dependency/build review.

## 5. Standards and reference frameworks

- **ABNT NBR ISO 9001:2026:** quality management, process approach, risk/opportunity treatment, leadership, documented evidence and continual improvement. ABNT catalogue identifies the Brazilian edition as in force and published 13 October 2026. This repository is not an ISO-certified QMS; organizational conformity and transition decisions require the SGQ owner and licensed standard review.
- **NIST SP 800-218 SSDF:** secure development practices covering organizational preparation, software protection, secure production and vulnerability response. NIST lists SP 800-218 Rev. 1 / SSDF 1.2 as a draft published 17 December 2025; use final SP 800-218 v1.1 as the final baseline until a successor is finalized, and track the draft without treating it as final.
- **OWASP ASVS 5.0.0:** verifiable application security requirements for WebView and web services. Build a control-to-requirement matrix after threat modeling and select an assurance level explicitly. Do not claim verification without evidence.
- **Repository privacy baseline:** docs/security/privacy-engineering-lgpd-baseline.md, .lgpd/ artifacts and SECURITY.md remain mandatory. This is not legal advice or LGPD certification.

Maintain a standards register with version, status (final/draft), scope, applicable controls, evidence and next review date. Recheck official sources before each major release.

## 6. Diagnostics integration policy

The independent project Lvc4br/Diagnostics is the preferred optional technical diagnostics provider. It MUST remain an adapter, not a hard dependency of collaboration functionality.

### Integration boundary
- Implement a narrow adapter behind an internal diagnostics interface. Core collaboration, editing, session join/leave and recovery MUST continue if Diagnostics is absent, disabled, incompatible or failing.
- Integration is opt-in/configurable and disabled by default until a reviewed release candidate passes compatibility and privacy gates. No automatic download, installation, update or network transmission.
- Detect and verify Diagnostics ABI version at startup. Upstream describes its C ABI as experimental; incompatible versions MUST degrade safely.
- Package header and native library only as a matched, verified release set. Do not link an unpinned branch or silently vendor upstream source. Pin a release/tag or immutable commit, record license and checksums, and review redistribution rights. Upstream README currently says there is no LICENSE file; redistribution is blocked until explicit licensing permission is established.
- Follow upstream integration contract: one Runtime per process, isolated writable data directory and ACL, stable non-personal application identifier, known event/operation codes, flush/shutdown off UI thread, and no shared journal across processes.
- Distinguish Accepted from Persisted. Never report Supervisor-confirmed or Manager-confirmed unless the exact upstream version provides and verifies that state.
- Adapter calls MUST be bounded and asynchronous from UI-critical paths, avoid unbounded queues, apply backpressure/drop policy by severity and isolate exceptions/crashes. Diagnostics failure MUST NOT take down extension or server.
- Server and extension processes use separate Diagnostics instances/directories. Do not add a privileged service or remote upload path.

### Allowed event data
Use a strict allowlist of event codes and bounded structured fields: component, severity, event code, generated correlation ID, build/version, duration and sanitized error category.

Never collect workspace source/text, document contents, terminal input/output, keystrokes, screenshots, clipboard, identifying absolute paths, invitation/access/refresh tokens, passwords, session secrets, raw network payloads, personal identifiers or unrestricted exception context. Sanitize before the Diagnostics API call. Reject unknown fields. No hidden telemetry or external transmission.

### Rollout gates
1. Review upstream ABI, SDK package, platform support, security model, license and immutable artifact.
2. Define event catalog, data-flow diagram, retention and user/admin configuration.
3. Implement adapter with feature flag and no-op fallback.
4. Add contract tests for ABI mismatch, unavailable library, write failure, queue saturation, shutdown, malformed input and privacy redaction.
5. Verify Windows/macOS/Linux separately; do not infer support.
6. Enable only after security/privacy review and release evidence.

See docs/engineering/diagnostics-integration-adr.md.

## 7. Release readiness checklist

- [ ] Scope, requirements, acceptance criteria and ADRs reviewed.
- [ ] PR and commits traceable and reviewed.
- [ ] Tests and CI evidence for exact release commit; skips disclosed.
- [ ] Dependency, license and security review completed; lockfile committed.
- [ ] Migration and rollback/recovery notes available.
- [ ] Threat model and privacy/data-flow artifacts updated.
- [ ] No secrets or sensitive payloads in logs, fixtures or artifacts.
- [ ] Changelog, version, compatibility matrix and support policy updated.
- [ ] Reproducible build/package, checksums and signing where applicable.
- [ ] Vulnerability reporting and incident-response path available.
- [ ] Every remaining release-blocking exception has explicit risk acceptance.

A checked item means evidence exists and was reviewed; it is not a certification declaration.
