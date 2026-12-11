# Relatório de estado, auditoria e continuidade do desenvolvimento

**Data:** 11/12/2026  
**Repositório:** `Lvc4br/collaboration-platform`  
**Base deste relatório:** commit `27ce8c5ba76f8c8c403a14da1c91fca088d1bd5a` — branch `fix/snapshot-zero-sequence-receipts`  
**Tipo de avaliação:** inspeção estática de código, migrações, documentação e estado das pull requests. Não representa teste de execução, certificação de segurança ou aceite de produção.

## 1. Estado executivo

**Classificação: PRE-ALPHA / desenvolvimento ativo / não pronto para produção ou v1.0.0.**

A linha de desenvolvimento contém uma base funcional ampla: sessões e papéis, convites, autenticação realtime, presença, edição colaborativa Yjs, persistência PostgreSQL, extensão VS Code, infraestrutura self-hosted e um piloto experimental de terminal compartilhado. Entretanto, a cadeia de mudanças permanece em pull requests Draft e ainda há bloqueios de confiabilidade, recuperação, segurança e operação.

A branch `main` não deve ser interpretada como contendo todas as funcionalidades da cadeia de desenvolvimento.

## 2. Estado das pull requests verificadas

| PR | Escopo | Estado verificado |
|---|---|---|
| [#91](https://github.com/Lvc4br/collaboration-platform/pull/91) | Consolidação do candidato de piloto 0.2.0 | Aberta, Draft, não integrada |
| [#94](https://github.com/Lvc4br/collaboration-platform/pull/94) | Avaliação Vercel Functions + Upstash | Aberta, Draft, não integrada |
| [#96](https://github.com/Lvc4br/collaboration-platform/pull/96) | Auditoria técnica, README e roadmap | Aberta, Draft, não integrada |
| [#97](https://github.com/Lvc4br/collaboration-platform/pull/97) | Corrigir recibos de snapshot com sequência zero | Aberta, Draft, não integrada |

As PRs #96 e #97 partem da linha `feat/vercel-functions-pilot` e são propostas independentes sobre essa base. A PR #97 foi verificada como mergeable no momento da consulta, mas isso não equivale a aprovação nem a CI verde. Não foi executado merge, deploy ou criação de tag.

## 3. Correção técnica recém-proposta — PR #97

Foi identificado um conflito entre o fluxo de snapshot e a constraint PostgreSQL: um documento vazio pode ter `expectedSequence = 0`, mas a tabela de recibos exigia `sequence > 0`.

A PR #97 adiciona a migração `013_document_snapshot_zero_sequence.sql`, substituindo a constraint para aceitar `sequence >= 0`. A alteração é aditiva e preserva migrações históricas.

**Estado da correção:** código/migração propostos na PR; ainda precisam de CI e teste de integração com PostgreSQL real. O teste deve cobrir snapshot inicial vazio, recuperação, repetição do mesmo `transferId`, rejeição de reutilização conflitante e rollback em falha. Não considerar o bloqueio fechado até esses critérios passarem.

## 4. Bloqueadores e riscos remanescentes

### P0 — Integridade e recuperação de documentos
1. **ACK pós-commit ausente:** o cliente não deve remover uma atualização pendente apenas porque o WebSocket aceitou o envio. O servidor precisa confirmar depois do commit no PostgreSQL.
2. **Persistência local ausente/incompleta:** updates pendentes e estado Yjs não podem depender apenas da memória do Extension Host. Implementar armazenamento durável e atômico em `context.globalStorageUri`, sem persistir tokens junto dos documentos.
3. **Retry idempotente:** cada operação precisa de identificador estável; retry deve reutilizar o mesmo identificador e o servidor deve deduplicar e responder com o resultado já confirmado.
4. **ACK de snapshot/transferência:** o buffer de transferência deve permanecer disponível até confirmação de que o snapshot foi persistido.
5. **Snapshot de sequência zero:** PR #97 proposta; aguarda validação real.

### P0 — Ordenação do outbox
A sequência de eventos de um agregado precisa ser monotônica e alocada transacionalmente para todos os tipos de evento do documento. Workers concorrentes não podem publicar um evento posterior enquanto um anterior do mesmo agregado está pendente, bloqueado ou em retry. Exigir deduplicação por event ID, detecção de lacunas e reconciliação com PostgreSQL.

### P1 — Consistência multi-gateway
- Eliminar a janela de corrida entre leitura inicial de `document.open` e registro da assinatura local.
- Garantir distribuição de presença, atividade, cursores e awareness no modo de transporte alternativo.
- Cobrir falhas de listener, lease expirada, reconexão e dois gateways concorrentes com testes determinísticos.

### P1 — Segurança de documentos
- Autorizar explicitamente documentos por sessão/workspace.
- Canonicalizar caminhos com `realpath` e impedir traversal e symlink escapando do workspace autorizado.
- Testar acesso cruzado entre sessões e caminhos fora do workspace.

### P1 — Transporte Vercel/Upstash
- Separar persistência durável XADD de wakeup Pub/Sub best-effort.
- Deduplicar reenvios por event ID.
- Detectar perda por trimming inclusive no cursor inicial.
- Não bloquear a inicialização pelo handshake SSE; manter polling fallback.
- Validar presença/awareness em múltiplas instâncias.
- Fazer aceite real em preview antes de anunciar suporte operacional.

### P1 — Qualidade operacional e produto
- Teste de aceitação em dois computadores, incluindo edição simultânea, queda de rede, reinício do Extension Host e recuperação.
- Backup/restore realmente exercitado, não apenas documentado.
- Testes de carga/abuso, observabilidade e revisão de segurança.
- Instalação, atualização e desinstalação de VSIX reproduzíveis.

## 5. Limitações que permanecem explícitas

- O terminal compartilhado é experimental, usa pipes (não PTY), executa com as permissões normais do usuário host e o workspace é somente o diretório inicial, não uma sandbox. Relay entre gateways e isolamento real de processos não estão implementados.
- Recomendação: manter terminal compartilhado fora do escopo estável do v1.0.0 até sandbox, PTY, ciclo de vida e relay serem resolvidos.
- Manter refresh de credenciais desabilitado por padrão até todos os clientes suportados serem compatíveis.
- Não habilitar produção, banco remoto, projeto Vercel, Upstash, secrets ou recursos pagos sem autorização explícita e plano de custo/segurança.
- A integração Vercel/Upstash continua experimental; a documentação não comprova implantação funcional.

## 6. Plano de desenvolvimento priorizado

| Ordem | Entrega | Critério de conclusão |
|---|---|---|
| 1 | Validar PR #97 | CI verde + integração PostgreSQL real para sequência zero e idempotência |
| 2 | ACK pós-commit e operação idempotente | ACK emitido somente após commit; duplicatas retornam o mesmo resultado |
| 3 | Persistência local e recuperação | Reinício/queda/reconexão sem perda de updates pendentes |
| 4 | ACK e recuperação de transferências | Buffer preservado até snapshot confirmado |
| 5 | Sequência e ordenação do outbox | Testes concorrentes, retry, lease expirada e duplicidade |
| 6 | Corrida document.open + autorização/path safety | Testes multi-gateway e de filesystem |
| 7 | Upstash/presença/observabilidade | Testes de falha parcial e aceite em preview |
| 8 | Aceite de produto e release | Dois computadores, VSIX, segurança, backup/restore, docs e CI no SHA candidato |

## 7. Critérios para v1.0.0

Não criar tag ou declarar v1.0.0 até que:
- todos os P0/P1 aplicáveis estejam corrigidos e cobertos;
- CI esteja verde no SHA exato da release;
- instalação/atualização da extensão esteja validada;
- aceite em dois computadores passe;
- segurança, backup/restore e operação estejam revisados;
- limites e recursos experimentais estejam explicitamente documentados;
- versões de extensão, servidor, protocolo e release estejam alinhadas.

Janeiro de 2027 permanece uma meta agressiva de planejamento, não uma garantia.

## 8. Escopo e limitações desta atualização

Este relatório e as atualizações de README/roadmap são documentação versionada numa branch própria. Não alteram `main`, não integram PRs, não executam testes, não criam recursos externos e não fazem deploy. A PR #97 é uma proposta de correção ainda pendente de validação. Os achados devem ser tratados como fila de trabalho verificável, não como certificação de que as correções foram concluídas.


## 9. Decisão arquitetural registrada — ACK pós-commit

A inspeção detalhada confirmou três problemas concretos no fluxo atual:
- `RealtimeConnection.sendMessageAsync()` confirma apenas o callback de envio do WebSocket.
- `DocumentSyncManager.flushPending()` remove o update da fila logo após esse callback, sem aguardar commit no repositório.
- O servidor deriva o ID idempotente de `message.messageId`, que pode mudar em um retry; transferências grandes também precisam preservar retry até o commit do snapshot.

O contrato foi registrado em [ADR — confirmação de persistência de atualizações](../architecture/adr-document-update-post-commit-ack.md). A decisão exige UUID estável por operação, ACK direcionado ao autor somente após commit, resposta idempotente para duplicatas, rejeição de reutilização conflitante e o mesmo princípio para snapshots transferidos.

**Estado:** decisão arquitetural aceita e documentada nesta branch; implementação, testes automatizados e recuperação local durável continuam pendentes. Não marcar o P0 como concluído.
