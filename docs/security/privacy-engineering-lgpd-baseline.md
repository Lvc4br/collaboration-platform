# Privacy Engineering Baseline — Collaboration Platform

**Status:** mandatory engineering baseline for this repository  
**Reference toolkit:** [goul4rt/lgpd-skills](https://github.com/goul4rt/lgpd-skills) — LGPD Privacy Engineering Toolkit (MIT)  
**Applies to:** VS Code extension, collaboration server, protocol, persistence, local agent/capabilities, self-hosting, tests, docs, and future clients.

This document adopts the privacy-engineering workflow and control themes of `lgpd-skills` as a project rule. It is an internally authored adaptation, not a copy of the toolkit's skills and not a claim of legal compliance. Treat the linked toolkit as a living reference; pin/review its revision during formal audits and verify legal claims against current primary sources (Planalto and ANPD). The repository-only review cannot certify organizational or legal compliance.

## Non-negotiable development rules

1. **Privacy by design and default.** Every feature must consider personal data and confidential workspace/code content from its design stage. Collect, transmit, expose, and retain only what is necessary for a stated feature purpose.
2. **No hidden collection.** Telemetry, analytics, diagnostics upload, or content collection must not be introduced silently. Make it disabled by default, disclose exactly what is collected and why, obtain explicit opt-in where appropriate, and provide a withdrawal path. Never send workspace text, source code, credentials, tokens, or file contents as telemetry.
3. **Explicit user consent and clear scope.** Workspace sharing remains an explicit user action. Explain session participants, shared scope, roles, and any capability with local impact. Consent to collaboration is not consent to terminal execution, filesystem access, debugging, or port forwarding; each sensitive capability needs its own scoped approval.
4. **Data-flow inventory before implementation.** For a feature that touches personal data, credentials, workspace contents, logs, or persistence, document the data categories, source, purpose, recipients/processors, transport, storage location, retention, deletion, and access control in its design/PR. Update the threat model and privacy data map when the flow changes.
5. **Least privilege and isolation.** Enforce authorization on the server and at capability boundaries; never rely only on client UI. Scope tokens, grants, queries, document identifiers, and audit visibility to the minimum session/participant/resource. Re-check authority after asynchronous boundaries.
6. **Safe logs and errors.** Logs, traces, crash reports, and error responses must not contain raw bearer credentials, invitation/refresh tokens, secrets, personal-data payloads, workspace source, or full protocol message bodies. Use allowlisted metadata, redaction, bounded fields, and non-reversible or appropriately pseudonymous identifiers where needed. Tests must assert sensitive fields are absent.
7. **Secure storage and transmission.** Use VS Code SecretStorage for client credentials; do not store tokens in settings, plaintext files, URLs, shell history, or telemetry. Require HTTPS except loopback development. Encrypt sensitive persisted data where the threat model and deployment require it; document key management rather than inventing cryptography.
8. **Retention, deletion, and recovery.** Define retention per data class. Session data, presence, invitations, document snapshots/journals, logs, and audit records must have explicit lifecycle rules. Deletion must account for backups, replicas, outbox/retry queues, and recovery artifacts. Never silently discard unacknowledged user edits to meet a retention or capacity bound.
9. **Data-subject and incident workflows.** Identify technical mechanisms needed to locate, export, correct, or delete personal data and route requests to the responsible controller. Maintain a documented incident triage path, evidence preservation, escalation, and response timelines based on current ANPD rules. Do not automate legal notification decisions as if they were definitive.
10. **Children/minors.** If a feature is intended for or likely to process minors' data, explicitly assess the applicable LGPD/ECA Digital safeguards, best-interest, age-appropriate notices, guardian involvement where applicable, and risk; do not assume adult-only scope without evidence.
11. **Processors and third parties.** For each external service, inventory data sent, purpose, region/international transfer, retention, access, and contractual/processor role. Minimize data and require human/legal review of contracts and transfer mechanisms.
12. **Privacy-preserving tests.** Use synthetic fixtures only. Add regression tests for authorization boundaries, redaction, consent defaults/withdrawal, retention/deletion, and data isolation whenever relevant. Never commit real user records, credentials, logs, or session archives.
13. **Human checkpoint.** A feature with material privacy impact cannot be marked ready solely by an AI agent. Record unresolved legal/organizational questions and require review by the project owner plus qualified privacy/legal personnel when appropriate.
14. **Evidence, not assertions.** Distinguish implemented controls, source-reviewed behavior, tests authored, tests actually executed, and external/legal controls not verified. Do not state “LGPD compliant”, “certified”, or “secure” without defined scope and evidence.

## Required privacy checklist for feature work

Before declaring a privacy-relevant change complete, record:
- [ ] Purpose and necessity; data minimization rationale.
- [ ] Data categories and end-to-end flow (client → server/third parties → storage/logs/backups).
- [ ] Consent/notice and opt-out or withdrawal behavior, if applicable.
- [ ] Authentication, authorization, and isolation checks at each boundary.
- [ ] Logging/telemetry review with redaction and no content/credential leakage.
- [ ] Storage, encryption/key handling, retention, deletion, and backup behavior.
- [ ] DSAR/export/correction/deletion implications and incident-response implications.
- [ ] Risks involving minors and third-party/international processing assessed where applicable.
- [ ] Synthetic tests and evidence added; actual execution status explicitly stated.
- [ ] Threat model and `.lgpd/` living artifacts updated when warranted; human checkpoint recorded for material risks.

## Living artifacts

For substantive privacy-sensitive work, maintain repository artifacts under `.lgpd/` (do not put actual personal data there):
- `.lgpd/STATUS.md` — scope, review status, assumptions, and known gaps.
- `.lgpd/discovery.md` — evidence-backed code inventory with file/line references.
- `.lgpd/data-map.md` — data categories, purposes, recipients, storage, and lifecycle.
- `.lgpd/gaps.md` — prioritized technical gaps vs. external organizational/legal actions.

Create additional ROPA/RIPD/LIA/incident/vendor artifacts only when applicable; mark them drafts and avoid unsupported legal conclusions. Do not generate these documents with real personal records.

## Source and legal boundaries

- Reference: https://github.com/goul4rt/lgpd-skills
- Primary legal references must be checked fresh: https://www.gov.br/anpd/ and https://www.planalto.gov.br/
- This engineering baseline is not legal advice. Legal basis, controller/processor roles, breach notification, contractual obligations, and final public privacy notices require qualified human review.
