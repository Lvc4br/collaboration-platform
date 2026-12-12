# Roadmap

This roadmap distinguishes delivered work on the current feature line from planned work. A checked item means implementation and tests exist in the draft feature-branch chain; it does not mean the work has been merged into `main` or is production-ready.

## M0 — Foundation
- [x] Public repository and Apache-2.0 license.
- [x] Architecture boundaries, ADRs, security and contribution policies.
- [x] CI foundation validation.

## M1 — Session lifecycle and persistence
- [x] Versioned protocol envelope and runtime validation.
- [x] Session lifecycle domain and owner/editor/viewer authorization.
- [x] Local HTTP API: create, join, read, change role, leave.
- [x] In-memory and PostgreSQL repositories and migrations.
- [x] PostgreSQL runtime bootstrap and real-database integration tests on the feature line.
- [ ] Account identity, hardened account auth, audit persistence, and organization management.
- [x] Refresh-token families, atomic rotation, operation-ID duplicate handling, reuse detection, and leave/close revocation (PRs #80/#81). Defaults: 30-day inactivity and 90-day absolute lifetime. Short access-token expiry (10-minute default) is opt-in after compatible clients are deployed; migration 010 invalidates legacy access tokens and participants must rejoin after rollout.
- [x] Invitation expiry, owner-only rotation/revocation, database-time validation, and PostgreSQL cross-gateway integration coverage (PRs #78/#79). Default lifetime is 24 hours, configurable from 5 minutes to 7 days.
- [x] Active socket invalidation on credential revocation and participant role refresh.

## M2 — Realtime presence and transport
- [x] Authenticated WebSocket upgrade using bearer authorization header.
- [x] Server-side token-to-session/participant resolution.
- [x] In-process session rooms and online participant snapshots.
- [x] Join/leave presence fan-out, including multi-connection counting.
- [x] Ping/pong heartbeat and bounded frame sizes.
- [x] Transfer rate limits, per-connection memory bounds, timeouts, and outbound backpressure.
- [x] Per-address HTTP rate limits for session creation, join, read, role change, leave, and credential refresh.
- [x] VS Code connection status, participant list, and bounded reconnect.
- [x] Per-connection rate limits for presence and document events, plus bounded pending-message queues.
- [ ] Broader abuse, load, and distributed-rate-limit testing.
- [x] PostgreSQL-backed cross-gateway participant presence snapshots, join/leave fan-out, per-connection leases, bounded expiry, and listener recovery.
- [x] Cross-gateway generic `presence.update` activity-state fan-out with PostgreSQL-backed per-connection activity leases and VS Code focus/cursor hints.
- [x] PostgreSQL-backed participant rate limits shared across gateways for presence, document operations, and chunked transfers.
- [x] PostgreSQL-backed cluster-wide connection admission with serialized session/global capacity checks and lease-coordinated heartbeats.
- [x] Concurrent PostgreSQL admission/rate-limit contention tests and real two-gateway rate-limit enforcement coverage.
- [ ] Broader abuse, sustained-load, and distributed failure testing.

## M3 — Collaborative document editing
- [x] Adopt Yjs for shared text documents.
- [x] Document update authorization and schema/size validation.
- [x] CRDT update transport, durable journal, snapshots, and compaction.
- [x] Large initial/incremental sync and large updates through chunked transfers.
- [x] VS Code local/remote text synchronization and viewer read-only behavior.
- [x] Offline local update reconciliation and reconnect tests.
- [ ] Post-commit document ACK implementation in progress on `feat/post-commit-document-ack-runtime`: stable operation IDs, server commit ACK/rejection, transfer commit ACK, and client queue retention/retry are coded; CI and runtime tests still pending.
- [x] Remote cursors/selections with Yjs relative cursor anchors.
- [x] Multi-instance durable document update fan-out through PostgreSQL notifications and consistent snapshot/journal reads.
- [x] Cross-gateway cursor/selection awareness leases, fan-out, removal, and recovery from listener interruption.
- [x] Real PostgreSQL two-gateway integration coverage for document updates and awareness.
- [ ] Broader concurrency, fuzzing, and long-running session tests.

## M4 — VS Code product experience
- [x] Activity Bar, Sessions and Participants views.
- [x] Start/join/leave commands and SecretStorage.
- [x] Initial visual identity and status states.
- [x] Explicit workspace-sharing consent and sensitive-path exclusions.
- [x] Participant-colored cursor and selection decorations.
- [x] Owner-managed participant editor/viewer roles from the VS Code Participants view, backed by server-side authorization.
- [x] Live cross-gateway participant role-change notifications and local VS Code permission-state reconciliation.
- [x] Live session summary with connection, participant, role, activity, and aggregate connection counts.
- [x] Reproducible VSIX packaging with a downloadable CI artifact (not a Marketplace release).
- [x] Screen-reader labels for session/participant trees and Brazilian Portuguese localization for manifest and runtime UI.
- [x] Owner-only invitation rotation/revocation commands, expiry display, and pt-BR localization.
- [x] Atomic SecretStorage credential pair, proactive refresh, cross-window operation coordination, realtime reconnect with rotated access token, and rejoin recovery that preserves unsent local edits in memory.
- [ ] Durable pending-document journal in VS Code global storage (implementation in progress on `feat/durable-document-recovery`: atomic journal, startup restoration before `document.open`, and ACK-driven cleanup; tests/CI pending).
- [ ] Broader accessibility audit, additional locales, UX polish, and Marketplace release.

## M5 — Secure local capabilities
- [x] Scoped capability-grant domain with local-host consent, editor-only grants, expiry, resource/action checks, revocation, and structured audit events.
- [x] Host-owned in-memory LocalCapabilityAuthority with private grant registry, local approval callback, current-role rechecks, participant/session revocation, structured audit, and emergency stop.
- [x] Implement an isolated child-process IPC bootstrap with session/host-bound handshake, strict sequence validation, private in-memory grant registry, per-action authorization, revocation, and emergency stop.
- [x] Add a LocalCapabilityBroker that synchronizes the host consent authority and agent registry, rolling back grants or force-stopping the agent on IPC failures.
- [x] Wire LocalCapabilityAuthority and LocalAgentClient into VS Code host-consent UI and authenticated session request flow for the early shared-shell pilot.
- [x] Local agent and explicit capability grants wired to the OS-level shell process for the early shared-shell pilot; this is not OS sandboxing.
- [x] Early host-approved shared-shell pilot with editor-only grants, bounded IPC, expiry/revocation, and emergency stop. Limitations: pipe-based (not PTY), same-gateway relay, host-user OS permissions; workspace is only the initial working directory.
- [ ] True PTY terminal parity, cross-gateway terminal relay, and OS-level process isolation.
- [ ] Debugging and port forwarding with consent and audit.
- [x] Host revocation and local emergency stop for the early shared-shell pilot.

## M6 — Deployment and ecosystem
- [x] Single-host Docker Compose self-hosting baseline with PostgreSQL, mounted secrets, loopback binding, and container hardening.
- [x] PostgreSQL backup/restore, safe backup retention, Caddy TLS/reverse-proxy baseline, and self-hosted restart/persistence CI verification.
- [ ] Vercel Functions deployment adapter, Hobby-duration reconnect acceptance, cross-instance terminal feature gating/relay, and PostgreSQL LISTEN/NOTIFY connection-topology validation (architecture investigation documented; not deployable yet).
- [ ] Broader production operations, monitoring, disaster-recovery drills, and multi-region deployment.
- [ ] P2P and authenticated relay fallback.
- [ ] Public SDK, plugin API, and additional editor adapters.
- [ ] Organizations, SSO, retention, audit export, and operational hardening.

- [ ] P0 — Outbox: sequência monotônica própria por agregado de documento e claim serializado por predecessor não publicado; implementação em `fix/outbox-per-aggregate-ordering`, aguardando CI e PostgreSQL real.


## Release 1.0.0 — bloqueadores atualizados (12/12/2026)
- [x] PR #107: reconciliar o estado autoritativo antes do sync inicial quando `document.open` concorre com commits de outro gateway; CI completa aprovada no head `755d03530bfa12d31c5a0c6af0938155a9e94099`.
- [ ] PR #109: tratar Pub/Sub como wakeup best-effort após XADD durável; aguardar CI completa.
- [ ] Validar autorização de documentos e recursos por sessão/workspace, incluindo traversal, symlinks e acesso cruzado.
- [ ] Testar recuperação com reinício real do Extension Host e aceite com dois computadores.
- [ ] Executar revisão de segurança, backup/restore e runbook operacional antes da tag 1.0.0.

- [ ] PR #110: iniciar polling durável Upstash sem aguardar handshake SSE; implementação e teste adicionados, aguardando CI.

- [x] PR #109: wakeup Pub/Sub best-effort após XADD durável; CI completa aprovada.
- [x] PR #110: polling durável inicia independentemente do handshake SSE; CI completa aprovada.
- [ ] PR #111: teste determinístico de downgrade de role enquanto uma escrita está enfileirada; aguardar CI.

- [x] P0 — ACK pós-commit e recuperação durável: PRs #100 e #101 com CI completa aprovada; reinício real do Extension Host ainda pendente de aceite.
- [x] P0 — ordenação do Outbox por agregado: PR #102 com CI completa aprovada, incluindo suíte PostgreSQL integrada.

- [ ] PR #111: primeira CI identificou erro no cenário (participante não promovido antes do downgrade); teste corrigido no head `ef47482159fa6620d7667213f8c701d44d10a7be`, nova CI pendente.


## Continuidade sem CI — 12/12/2026

- [ ] PR #111: teste de downgrade de role corrigido novamente para aguardar a presença do convidado antes da promoção; head atual `764ec080c1193496667110349cc84f54a5b7f64f`. A execução de CI foi suspensa por indisponibilidade temporária de tokens/recursos; validação integral será retomada após a renovação no fim do mês.
- [x] Adicionado teste de isolamento entre sessões com o mesmo `documentId`: a segunda sessão deve receber estado vazio mesmo após a primeira persistir conteúdo nesse identificador. Código no head `4e44b355ec70260bb714538ceaddc8b4b5ea65fc` (a branch pode avançar com commits posteriores).
- [ ] Validar localmente a suíte de realtime quando houver ambiente de desenvolvimento disponível; até lá, testes adicionados permanecem não executados.
- [ ] Após a renovação dos recursos de CI: executar a matriz completa, corrigir falhas, repetir testes de persistência PostgreSQL, Windows/VSIX e validar o fluxo integrado da cadeia de PRs.

- [x] Acrescentado teste de envelope realtime com `sessionId` adulterado: socket autenticado na sessão A deve fechar com código 1008 ao receber mensagem que declara sessão B. Commit atual da branch: `1ba573b6932714c43356a45a5565c4010a4784c7`. Não executado (CI suspensa).
