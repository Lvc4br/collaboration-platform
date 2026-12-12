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


## 9. Atualização de desenvolvimento — PR #100

**Branch:** `feat/post-commit-document-ack-runtime`  
**PR:** https://github.com/Lvc4br/collaboration-platform/pull/100  
**Estado:** aberta, Draft, não integrada. O GitHub confirmou `mergeable=true` na última consulta.

A implementação proposta inclui:
- envelopes validados `document.update.ack`, `document.update.rejected` e `document.transfer.ack`;
- `operationId` UUID estável por operação, usado para derivar a chave idempotente de persistência;
- ACK de atualização após retorno bem-sucedido de `appendUpdate()`, com a sequência confirmada;
- ACK de transferência após retorno bem-sucedido de `storeSnapshot()`;
- cliente realtime aguardando ACK, mantendo timeout/reconexão como falha não confirmada;
- fila local mantendo bytes e ID da operação até a confirmação, preservando IDs pendentes durante reconciliação de reconexão;
- testes adicionados para ACK/retry idempotente no servidor e retenção/reuso de ID no gerenciador de sincronização.

**CI observado:** os workflows `CI` e `Package VS Code extension` foram iniciados e estavam `in_progress` na consulta. Nenhum resultado verde foi confirmado ainda. Os testes não foram executados localmente nesta sessão.

**Limitações abertas:** journal durável no armazenamento global do VS Code ainda não foi implementado; o caminho de rejeição por réplica stale precisa de reconciliação automatizada e teste; concorrência da fila e ACK de transferências precisam de validação completa. Portanto, este P0 permanece aberto até CI e testes passarem.


### CI — diagnóstico e correções subsequentes

A execução inicial da CI no SHA `265867830fd31fa95fe01bdc6682b894537da6ee` falhou em dois testes:
1. O teste de migrações esperava até `012_event_aggregate_sequences.sql`; foi atualizado para incluir a migração `013_document_snapshot_zero_sequence.sql` já presente na base desta PR.
2. O teste de transferência em chunks esperava receber imediatamente o relay no socket do autor; agora diferencia o ACK de persistência enviado ao autor do relay recebido pelo observador e verifica o `transferId`.

O workflow de empacotamento/testes da extensão passou naquele SHA. A CI principal ainda estava falhando no SHA anterior, e não havia execução concluída para o SHA mais recente `b4fb3eb0f8bb59468e48c16015f4a7131d228cc7` no momento desta atualização. Portanto, as duas correções estão commitadas, mas ainda não estão validadas por uma execução posterior.


### Resultado de CI — SHA `258e5af7bf5260825450a9733a9a665f1d444b97`

A execução mais recente observada para o código e testes desta etapa concluiu com sucesso:
- workflow **CI**: sucesso;
- testes de backend: **208 passaram, 0 falharam**;
- testes de persistência/integration no job: **48 passaram, 0 falharam**;
- validação da extensão VS Code no job Windows: sucesso;
- workflow **Package VS Code extension**: sucesso.

O teste adicional de rejeição pós-commit/stale foi incluído no SHA `258e5af7bf5260825450a9733a9a665f1d444b97`, e a CI desse SHA também concluiu com sucesso. Isso valida a suíte automatizada executada pelo pipeline, mas não substitui o aceite manual em duas máquinas nem comprova recuperação após reinício do Extension Host.

**Conclusão desta etapa:** o fluxo de ACK pós-commit e os testes automatizados correspondentes estão implementados na branch e a CI está verde no SHA acima. A PR #100 continua Draft e não integrada. Persistência local durável após reinício do Extension Host continua como o próximo P0.


## 11. Recuperação durável local — PR #101

**Branch:** `feat/durable-document-recovery`  
**PR:** https://github.com/Lvc4br/collaboration-platform/pull/101  
**Base:** PR #100 (`feat/post-commit-document-ack-runtime`)  
**Estado:** aberta, Draft, não integrada.

Foi adicionado o `DocumentRecoveryStore`, integrado ao `DocumentSyncManager` e à ativação da extensão:
- journal de operações pendentes em `context.globalStorageUri`;
- chave de arquivo derivada de SHA-256 da sessão/documento;
- bytes Yjs e `operationId` estável, sem tokens ou credenciais;
- escrita em temporário exclusivo, fsync e rename atômico;
- restauração do journal antes de enviar `document.open`;
- envio bloqueado até persistência local; remoção após ACK;
- falhas de leitura/gravação não descartam pendências silenciosamente.

Foram adicionados testes para round-trip do journal, isolamento de sessão/documento, remoção da fila vazia, dados corrompidos, validação de UUID/tamanho e simulação de recuperação após reinício do gerenciador.

**CI inicial:** lint e empacotamento VSIX passaram; a suíte da extensão encontrou uma corrida no teste de reconexão offline, pois o teste alterava a conectividade antes de aguardar a tentativa de envio terminar. O teste foi corrigido para aguardar a conclusão da tentativa offline antes de reconectar. A nova execução para o SHA `4761d3f25fd6db70c1833a81631cb274500b5dd8` estava em andamento no momento desta atualização; não declarar PR #101 verde até concluir.

**Limitação importante:** o teste automatizado simula reinício do gerenciador, não substitui o encerramento real do Extension Host no VS Code nem o aceite em dois computadores. A janela entre o evento de edição e a conclusão do fsync permanece documentada.


## 12. Correção P0 — sequência agregada e publicação ordenada do outbox

**Branch:** `fix/outbox-per-aggregate-ordering` (empilhada sobre PR #101).

A auditoria encontrou dois defeitos de integridade:
- eventos `document.updated` usavam a sequência do journal, enquanto compactação e snapshot calculavam `throughSequence + 1`; esses domínios de sequência não são intercambiáveis e podem colidir;
- `FOR UPDATE SKIP LOCKED` permitia que dois workers reivindicassem eventos diferentes do mesmo agregado, publicando o posterior antes do anterior quando o primeiro estivesse em retry ou lease ativa.

A correção proposta aloca uma sequência própria por agregado de documento na mesma transação PostgreSQL, usando `collaboration_event_aggregate_sequences` e reconciliando o contador com o maior valor já registrado no outbox. O claim agora exclui qualquer evento que tenha um predecessor ainda não publicado para o mesmo agregado. Um predecessor em retry, lease ativa ou dead-letter bloqueia os posteriores deliberadamente; avançar silenciosamente quebraria a ordem causal e exige reconciliação operacional.

Foram adicionados testes unitários da condição SQL e teste de integração PostgreSQL com dois workers, verificando que o segundo evento não é reivindicado até o ACK do primeiro.

**Validação pendente:** alterações foram registradas na branch, mas ainda não executadas pelo CI nesta atualização. A correção não fecha o P0 até a CI e o teste PostgreSQL real passarem. Eventos antigos já publicados não são reordenados; lacunas históricas e dead-letters exigem ferramenta/rotina de reconciliação futura.


**Primeira execução de CI da PR #102:** lint, testes da extensão no Windows, build de imagem/stack self-hosted e empacotamento VSIX passaram. A suíte de persistência encontrou quatro falhas nos testes: três mocks PostgreSQL não retornavam o novo contador agregado e uma asserção de payload não considerava `aggregateSequence`. Os testes foram atualizados para refletir a nova consulta e o contrato do evento. A nova execução para o head atual `4a4f9200f16d96bafade0f0b24c9c9a24c0375a3` ainda precisa ser observada; não declarar validação aprovada até a conclusão.


## 13. P1 — Corrida de registro de réplica durante document.open

A auditoria identificou uma janela entre a leitura do estado PostgreSQL e o registro da réplica em memória do gateway. Um commit confirmado nessa janela podia gerar uma notificação recebida quando ainda não havia entrada local; o evento era ignorado e a réplica podia iniciar defasada.

A correção registra a entrada com uma barreira `ready` na fila serializada antes de uma segunda leitura autoritativa. Eventos recebidos após o registro ficam enfileirados atrás dessa reconciliação; commits anteriores ao registro são capturados pela segunda leitura. Chamadas concorrentes a `document.open` aguardam a barreira.

Foi adicionado teste determinístico com dois gateways e leitura remota pausada: um update é confirmado durante a abertura remota, e o estado inicial do gateway remoto precisa incluir o texto confirmado.

**Validação pendente:** a branch `fix/document-open-cross-gateway-race-v2` ainda precisa passar pela CI e teste. A PR #102, da qual esta branch depende, também permanece sujeita à conclusão da CI de outbox.


**Atualização da segunda execução da CI da PR #102:** a suíte de persistência reduziu as falhas a duas asserções de payload, nos eventos de compactação e snapshot transferido. O diagnóstico foi confirmado nos logs: os eventos agora incluem `aggregateSequence: 6` e `aggregateSequence: 7`; ambas as expectativas foram corrigidas na branch base `fix/outbox-per-aggregate-ordering`. O próximo CI da cadeia (PR #103) deve validar o estado combinado. A PR #102 não deve ser marcada como aprovada antes disso.


## 14. Atualização de validação — 12/12/2026

### PR #102 — Outbox
O head `f49f3e327c5128242b501962fadf6bdf36d937fd` passou na CI principal (execução 49025204663) e no empacotamento VSIX (49025204642). A execução principal incluiu a suíte PostgreSQL real com dois workers, retries, ACK e os testes da cadeia; 209 testes passaram, sem falhas. O P0 de ordenação está validado na branch, mas a PR continua Draft e não foi integrada.

A validação encontrou duas expectativas antigas de sequência no teste de snapshot. Ambas foram corrigidas para refletir o domínio de sequência confirmado pelo repositório e o CI final passou no SHA acima.

### PR #106 — Corrida de document.open
A correção e o teste determinístico foram reaplicados sobre o head atualizado da PR #102, evitando a divergência de base que encerrou as tentativas #104 e #105. PR #106: https://github.com/Lvc4br/collaboration-platform/pull/106. Head `446df870e7296f03bda819c6fd6105e9cad9be62`. CI foi iniciada e permanece pendente nesta atualização.

### Escopo de segurança e release
O servidor trata `documentId` como identificador opaco limitado pelo protocolo, combina-o com `sessionId` para particionar o documento e não usa `payload.path` para acessar o filesystem. Portanto, traversal de caminho no servidor não é um vetor aplicável ao fluxo atual; ainda é necessário verificar a política de consentimento/allowlist no cliente para assegurar que a extensão nunca compartilhe arquivos fora do workspace autorizado. O aceite real do Extension Host e em duas máquinas permanece obrigatório.

### Prazo
O alvo solicitado é concluir até 31/12/2026. Para proteger a qualidade do núcleo v1.0.0, terminal compartilhado avançado e Vercel/Upstash ficam fora do caminho crítico e devem permanecer explicitamente experimentais/desativados se não forem validados. Não criar tag nem anunciar estabilidade até passar todos os gates de release.
