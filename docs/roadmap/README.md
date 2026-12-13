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
- [x] Post-commit document ACK: implementado na PR #100; CI foundation, Windows extension e VSIX aprovadas no head `45f628a68f78c7bba6736ba5dd053b54bd64c3eb`. Reinício real do Extension Host e validação integrada permanecem pendentes.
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
- [x] VSIX staging/package script and downloadable CI artifact on historical CI heads (not a Marketplace release); reproducible dependency lockfiles and clean-package verification remain pending.
- [x] Screen-reader labels for session/participant trees and Brazilian Portuguese localization for manifest and runtime UI.
- [x] Owner-only invitation rotation/revocation commands, expiry display, and pt-BR localization.
- [x] Atomic SecretStorage credential pair, proactive refresh, cross-window operation coordination, realtime reconnect with rotated access token, and rejoin recovery that preserves unsent local edits in memory.
- [x] Journal durável de updates pendentes no globalStorage, restauração antes de `document.open` e limpeza por ACK: implementado na PR #101; CI foundation, Windows extension e VSIX aprovadas no head `0f1f276397ab8efd3222f92aac1c4e74a4249650`. Aceite com reinício real do Extension Host ainda pendente.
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

- [x] P0 — Outbox: sequência monotônica própria por agregado e claim serializado por predecessor não publicado; implementação e testes integrados PostgreSQL aprovados na PR #102 no SHA `f49f3e327c5128242b501962fadf6bdf36d937fd`.


## Estado consolidado do projeto e gates da versão 1.0.0 — 13/12/2026

### Estado das PRs da cadeia principal

Todas as PRs abaixo continuam abertas, em Draft, sem merge. As aprovações de CI são históricas e vinculadas aos SHAs indicados; não representam validação dos commits posteriores nem aceite de produção.

| PR | Entrega | Último SHA validado / estado observado |
|---|---|---|
| #100 | ACK pós-commit e idempotência | CI foundation, Windows e VSIX aprovadas em `45f628a68f78c7bba6736ba5dd053b54bd64c3eb` |
| #101 | Journal local durável e recuperação | CI foundation, Windows e VSIX aprovadas em `0f1f276397ab8efd3222f92aac1c4e74a4249650` |
| #102 | Ordenação do Outbox por agregado | CI foundation, Windows e VSIX aprovadas em `f49f3e327c5128242b501962fadf6bdf36d937fd`; integração PostgreSQL registrada como aprovada |
| #107 | Reconciliação de abertura entre gateways | CI foundation e Windows aprovadas em `755d03530bfa12d31c5a0c6af0938155a9e94099` |
| #109 | XADD durável com Pub/Sub best-effort | CI foundation, Windows e VSIX aprovadas em `a07eecdaf9b0ec1d4488cc30ca0f9ad1fbf07758` |
| #110 | Polling Upstash independente do handshake SSE | CI foundation, Windows e VSIX aprovadas em `276b0a127ba5c343923b3fde75aea5cea920ef8d` |
| #111 | Corrida de downgrade e isolamento de sessão | Head observado `457888dbb6d4ebd0e9dbe66b466708d8134c9664`; duas verificações estavam `in_progress` na consulta. Não há conclusão registrada para esse head. |

### Escopo implementado nas branches de desenvolvimento

- Protocolo realtime com envelopes versionados, validação e sincronização Yjs.
- Sessões autenticadas, convites, papéis owner/editor/viewer, expiração e revogação de credenciais.
- Presença multi-gateway, cursores/seleções e limites distribuídos.
- Persistência PostgreSQL, journal de documentos, snapshots, compactação e ordenação do Outbox.
- ACK pós-commit, retry idempotente e journal local para atualizações ainda não confirmadas.
- Hardening adicional na branch de preparação: ACKs vinculados ao socket de origem, replay integral de transferências com mesmo ID, tratamento de desconexão durante persistência, erros correlacionados por operationId/transferId e retry automático com backoff e pausa offline.
- Verificação de saída de sessão com contagem de journals não confirmados (incluindo documentos fechados), exportação antes da limpeza e preservação explícita da recuperação local.
- Declarações TypeScript do protocolo alinhadas às mensagens runtime; a compilação de tipos ainda precisa ser executada.
- Extensão VS Code com experiência de sessões/participantes, consentimento de workspace, cursores e empacotamento VSIX.
- Piloto de terminal compartilhado com consentimento e grants locais, ainda experimental e sem sandbox de sistema operacional.
- Base self-hosted com Docker Compose, PostgreSQL, backup/restore e TLS/reverse proxy documentados.

### Trabalho de segurança adicionado à PR #111

- Teste determinístico para garantir que escrita enfileirada seja revalidada após downgrade de editor para viewer.
- Teste de isolamento entre duas sessões que usam o mesmo `documentId`; a sessão secundária deve receber documento vazio.
- Teste de rejeição de envelope realtime que declara `sessionId` diferente daquele associado ao socket autenticado.
- A correção de ordem dos eventos do teste de downgrade conecta o convidado e confirma presença antes de promovê-lo e iniciar a corrida.

Os testes novos estão no branch da PR #111, mas não foram confirmados por execução local nesta etapa. A consulta ao GitHub encontrou duas verificações já iniciadas para o head informado; não foram iniciadas novas execuções durante esta atualização.

### Bloqueadores para 1.0.0

- [ ] Confirmar a conclusão das verificações já iniciadas para PR #111 e validar os novos testes no ambiente local quando disponível.
- [ ] Executar no HEAD atual os novos testes de ACK/socket, replay de transferências, desconexão durante persistência, retry/backoff, saída com recovery pendente e contagem de journals; nenhum deles foi executado nesta etapa.
- [ ] Adicionar/validar lockfile de dependências e compilar as declarações TypeScript antes de chamar o pacote reproduzível.
- [ ] Reexecutar a matriz completa de CI após a renovação dos recursos/tokens informada pelo usuário.
- [ ] Executar a suíte realtime e a suíte completa do servidor, incluindo PostgreSQL real, dois gateways, retry, restart e concorrência.
- [ ] Validar o journal com encerramento e reinício real do Extension Host, não apenas reinício simulado do gerenciador.
- [ ] Realizar aceite ponta a ponta em dois computadores e redes distintas.
- [ ] Completar revisão de segurança de autorização por sessão/workspace, limites, credenciais, caminhos e symlinks quando operações reais de filesystem forem habilitadas.
- [ ] Criar o ícone Marketplace 128×128 após decisão de identidade visual e confirmar acesso/ownership do publisher.
- [ ] Ensaiar backup/restore, recuperação operacional, observabilidade e runbook.
- [ ] Decidir o escopo estável do terminal compartilhado; manter explícitas as limitações de PTY, isolamento OS e relay multi-gateway.
- [ ] Integrar a cadeia de PRs em ordem, após validação e revisão. Nenhuma integração foi realizada nesta atualização.

### Estado de release

**Ainda não é versão 1.0.0.** O repositório permanece em pré-alpha no `main`; as entregas acima existem em branches/PRs Draft. Não houve merge, deploy de produção, tag ou release 1.0.0.

### Observação sobre documentação

O `README.md` da branch `main` ainda descreve principalmente a fundação M1 e precisa ser atualizado por uma PR própria, deixando claro o contraste entre o estado do `main` e as funcionalidades presentes na cadeia de PRs. Esta roadmap acompanha o estado da cadeia de desenvolvimento, não o conteúdo já integrado ao `main`.


## Restrição operacional CI/CD — confirmada em 12/12/2026

- [!] O responsável confirmou que o projeto está sem tokens/créditos/recursos para CI/CD e demais execuções dependentes desses recursos no GitHub; a disponibilidade está prevista somente para janeiro de 2027.
- [x] Pausar novos workflows, builds remotos, deploys e execuções que consumam esses recursos até a renovação.
- [x] Manter o desenvolvimento ativo por revisão de código, análise estática, documentação e preparação de testes; não confundir isso com CI aprovada.
- [ ] Em janeiro de 2027, confirmar que os recursos voltaram antes de iniciar testes focados e a matriz completa.
- [ ] Consultar passivamente o resultado de execuções que já estavam em andamento, sem disparar novas tentativas.

A renovação em janeiro é uma previsão informada pelo responsável, não uma confirmação automática. Esta restrição é operacional e não deve ser classificada como falha técnica do produto.

- [x] Realtime authorization regression for an established WebSocket after owner-driven session closure (test authored; execution remains pending).
