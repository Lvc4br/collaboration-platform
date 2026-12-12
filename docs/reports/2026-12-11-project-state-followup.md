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


**Segunda execução da CI:** os mocks e payload de `document.updated` foram corrigidos; a suíte passou por essa etapa e encontrou duas asserções restantes nos payloads de compactação e snapshot transferido, que também passaram a carregar `aggregateSequence`. As duas asserções foram ajustadas para as sequências 6 e 7 observadas no fluxo de integração. A próxima execução no novo head ainda precisa confirmar a aprovação completa.


## 13. Continuação — corrida entre gateways e tolerância a falha de wakeup (12/12/2026)

### PR #107 — reconciliação de `document.open` entre gateways
**URL:** https://github.com/Lvc4br/collaboration-platform/pull/107  
**Branch:** `fix/cross-gateway-open-and-snapshot-sequence`  
**Head observado:** `755d03530bfa12d31c5a0c6af0938155a9e94099`  
**Estado:** aberta, Draft, mergeable; CI concluída com sucesso no head acima.

A branch reaplica a correção de prontidão/reconciliação da réplica antes do sync inicial e inclui teste determinístico de commit remoto durante o segundo carregamento de estado. A execução anterior identificou que a asserção de snapshot usava sequência incorreta após compactação parcial; foi corrigida para preservar a sequência do journal observada no cenário de integração. A execução do novo head ainda precisa concluir; não declarar a PR aprovada.

### PR #109 — falha de Pub/Sub não invalida XADD durável
**URL:** https://github.com/Lvc4br/collaboration-platform/pull/109  
**Branch:** `fix/upstash-publish-fallback-v2`  
**Base:** PR #107  
**Head:** `2f92ab1a9d07bdf8b1c4d3dbcee1022434daf17e`  
**Estado:** aberta, Draft, mergeable; CI enfileirada na última consulta.

No transporte Upstash, `XADD` é o ponto de aceitação durável. O `PUBLISH` de wakeup passou a ser best-effort: uma falha no aviso não propaga erro após a gravação durável, evitando que o chamador repita a operação e gere duplicata. A recuperação continua apoiada no `XREAD` periódico independente. Foi incluído teste que verifica que a operação não executa um segundo `XADD` quando o wakeup falha. A CI ainda precisa validar a alteração.

### Estado de validação observado
- PR #107: Windows e fundação concluídas com sucesso no SHA `755d03530bfa12d31c5a0c6af0938155a9e94099`; o job de testes inclui validação da stack self-hosted e persistência PostgreSQL após reinício.
- PR #109: Windows, fundação e build VSIX enfileirados.
- Nenhuma dessas PRs foi mesclada; nenhuma release/tag 1.0.0 foi criada.
- A correção de sequência do Outbox segue dependendo de CI verde no head atual e da validação PostgreSQL da suíte integrada.
- Próximos bloqueadores de lançamento: autorização/isolamento de recursos por sessão e workspace; validação de caminhos e symlinks; teste real de reinício do Extension Host e aceite em duas máquinas; revisão de segurança e ensaio de backup/restore.


### PR #110 — polling durável independente do handshake SSE
**URL:** https://github.com/Lvc4br/collaboration-platform/pull/110  
**Branch:** `fix/upstash-polling-independent-of-sse`  
**Head:** `d49566070a972b1a1b1e4d34fd0669000c0fc7ba`  
**Base:** PR #109  
**Estado:** aberta, Draft, mergeable; CI enfileirada na última consulta.

O handshake SSE do Pub/Sub era aguardado antes do primeiro polling durável, permitindo que uma conexão lenta ou travada atrasasse o início da reconciliação. Agora `connectWakeup()` inicia em background e o primeiro `XREAD` segue independente. Foi incluído teste com handshake pendente, verificando que `subscribe()` inicia e pode ser encerrado sem esperar o SSE. CI pendente.


## Atualização de validação — 12/12/2026 (consulta posterior)

As verificações dos heads atuais das seguintes PRs foram confirmadas como concluídas com sucesso:
- PR #107 — validação da fundação e extensão Windows.
- PR #109 — validação da fundação, extensão Windows e empacotamento VSIX.
- PR #110 — validação da fundação, extensão Windows e empacotamento VSIX.

As PRs continuam abertas como Draft e não foram integradas. O estado verde de CI não equivale a aceite manual em duas máquinas nem à release 1.0.0.

### PR #111 — regressão de downgrade de permissão com mensagem enfileirada
**URL:** https://github.com/Lvc4br/collaboration-platform/pull/111  
**Branch:** `test/role-downgrade-queued-message-race`  
**Head:** `181997223ed8f2c0bc280018cc437c1a4794b5ed`  
**Base:** PR #110  
**Estado:** aberta, Draft; CI pendente.

O novo teste cria uma corrida controlada: uma escrita de um editor fica aguardando a leitura autoritativa de identidade; enquanto isso, o proprietário rebaixa o participante para viewer. Ao liberar a consulta, a escrita deve ser rejeitada com `READ_ONLY` e não pode ser retransmitida ao proprietário. A alteração é somente de teste e protege o contrato de revalidação de permissões por mensagem.


## Consolidação de validações das PRs de base — 12/12/2026

Consulta aos check-runs dos heads atuais das PRs empilhadas confirmou:
- PR #100 — fundação, extensão Windows e VSIX: sucesso.
- PR #101 — fundação, extensão Windows e VSIX: sucesso.
- PR #102 — fundação, extensão Windows e VSIX: sucesso.
- PR #107 — fundação (incluindo stack self-hosted/PostgreSQL restart) e extensão Windows: sucesso.
- PR #109 — fundação, extensão Windows e VSIX: sucesso.
- PR #110 — fundação, extensão Windows e VSIX: sucesso.

Todas permanecem abertas como Draft, sem merge. A PR #111 é o único novo teste pendente desta sequência. Heads confirmados: #100 `45f628a68f78c7bba6736ba5dd053b54bd64c3eb`; #101 `0f1f276397ab8efd3222f92aac1c4e74a4249650`; #102 `f49f3e327c5128242b501962fadf6bdf36d937fd`; #107 `755d03530bfa12d31c5a0c6af0938155a9e94099`; #109 `a07eecdaf9b0ec1d4488cc30ca0f9ad1fbf07758`; #110 `276b0a127ba5c343923b3fde75aea5cea920ef8d`.

A sequência de branches está linear: #100 → #101 → #102 → #107 → #109 → #110 → #111. Nenhuma PR foi mesclada. Não criar release até resolver os testes reais do Extension Host, aceite multi-máquina, segurança operacional e revisão final.


### PR #111 — ajuste após primeira execução de CI
A primeira execução falhou no próprio teste de regressão, não em produção: o cenário tentava rebaixar um participante que ainda estava como viewer, portanto não havia transição de role nem evento `permission.changed` a aguardar. O teste foi corrigido para promover explicitamente o participante a editor antes de enfileirar a escrita e executar o downgrade. Novo head: `ef47482159fa6620d7667213f8c701d44d10a7be`. CI desse head enfileirada; não declarar aprovada até concluir.


## Continuidade de desenvolvimento sem CI — 12/12/2026

### Decisão operacional

O usuário informou que os tokens/recursos usados para CI e validações automatizadas do GitHub estão esgotados até a renovação prevista para o fim do mês. O desenvolvimento continuará sem iniciar novas execuções de CI. Nenhum resultado será descrito como aprovado até a retomada das verificações.

### PR #111 — correção da sincronização do teste

A primeira correção do teste de downgrade ainda tinha uma ordem de eventos inadequada: aguardava-se `session.join` antes de estabelecer a conexão WebSocket do convidado. O teste foi reordenado para conectar o convidado, confirmar `session.snapshot` e a entrada no owner, promover o participante a editor e aguardar os eventos `permission.changed` nos dois sockets antes de iniciar a corrida. Commit: `764ec080c1193496667110349cc84f54a5b7f64f`.

### Novo teste P0 — isolamento entre sessões

Foi adicionado em `apps/server/test/realtime.test.mjs` o teste `identical document IDs remain isolated across separate sessions`. Ele cria duas sessões distintas usando o mesmo `documentId`, persiste conteúdo na primeira e abre o documento na segunda. O estado recebido pela segunda deve permanecer vazio, prevenindo vazamento entre tenants/sessões por colisão de identificador lógico. Commit: `4e44b355ec70260bb714538ceaddc8b4b5ea65fc`.

**Status de validação:** o código foi registrado na branch do PR #111, mas a nova suíte não foi executada por CI nem localmente nesta etapa. A validação está explicitamente pendente; revisar o teste quanto ao formato do `document.sync.response` e ao ACK durante a retomada.

### Próxima sequência

1. Revisar o teste de isolamento e os caminhos de autorização/documento no código.
2. Continuar adicionando testes de regressão de segurança sem consumir CI.
3. Documentar as verificações locais indisponíveis como pendências, sem marcar como concluídas.
4. Após renovação: rodar primeiro a suíte focada de realtime, depois a suíte completa do servidor, persistência PostgreSQL, extensão Windows, build/VSIX e stack self-hosted.
5. Só então consolidar a cadeia de PRs, realizar aceite real do Extension Host e teste em duas máquinas. Nenhum merge ou release foi autorizado nesta etapa.


### Reforço adicional — identidade de sessão no envelope realtime

A implementação já compara `message.sessionId` com a sessão derivada da identidade autenticada do socket e fecha a conexão com código 1008 em caso de divergência. Foi adicionado teste de regressão que autentica um socket na sessão A e envia `presence.update` declarando a sessão B; a expectativa é fechamento por política, sem aceitar a operação. Commit: `1ba573b6932714c43356a45a5565c4010a4784c7`. Este teste, assim como o isolamento por `documentId`, ainda aguarda execução local/CI.
