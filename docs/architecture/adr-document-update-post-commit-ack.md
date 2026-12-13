# ADR: confirmação de persistência de atualizações de documento

- **Status:** Accepted — implemented on the current preparation branch; current-head runtime validation remains pending.
- **Data:** 2026-12-11
- **Escopo:** protocolo realtime, gateway, extensão VS Code e persistência.

## Contexto

O cliente atualmente considera uma atualização concluída quando o callback de envio do WebSocket retorna sucesso. Isso confirma apenas que o frame foi aceito pelo transporte local; não confirma que `appendUpdate()` concluiu a transação no banco. Além disso, o identificador de deduplicação do servidor deriva do `messageId` do envelope, que pode mudar em uma tentativa posterior.

A fila `pendingUpdates` é mantida somente em memória e pode ser descartada no fechamento do documento ou no encerramento do Extension Host.

## Decisões de protocolo

1. Cada operação lógica de escrita recebe um `operationId` UUID criado uma única vez no cliente e mantido em todas as tentativas.
2. Para `document.update`, o servidor valida o UUID e usa-o como chave idempotente de persistência. O hash do payload continua sendo verificado pelo repositório: reutilizar o mesmo ID com bytes diferentes é conflito, nunca sobrescrita.
3. O servidor envia `document.update.ack` ao autor **somente depois** de `appendUpdate()` retornar com sucesso (transação confirmada), incluindo `documentId`, `operationId` e `serverSequence`. Repetir uma operação idêntica retorna ACK com a sequência original.
4. O servidor envia uma rejeição correlacionada e estruturada quando a operação não pode ser persistida. Falha de banco, conflito de ID e réplica desatualizada não podem ser apresentados como sucesso.
5. O cliente remove uma operação da fila apenas ao receber o ACK correspondente. Timeout, desconexão ou ausência de resposta preservam a operação e repetem o mesmo `operationId`.
6. A mesma semântica de confirmação será aplicada a transferências grandes: o buffer/estado de retry não será considerado concluído antes do commit de `storeSnapshot()`. O identificador estável da transferência será reutilizado no retry.
7. ACKs e rejeições são mensagens de controle direcionadas ao autor, não broadcasts para todos os participantes. Atualizações de conteúdo continuam sendo difundidas separadamente após a persistência.

## Implementação entregue na branch de desenvolvimento

1. Adicionar UUID de operação ao schema de `document.update` e os envelopes de ACK/rejeição, com testes de validação estrita.
2. Ajustar o handler do gateway para persistir usando o ID estável e responder somente após commit, inclusive no caminho idempotente.
3. Adicionar correlação de ACK no cliente realtime; o callback de `socket.send` deixa de ser confirmação de persistência.
4. Ajustar `DocumentSyncManager` para manter operações pendentes até ACK e reaproveitar o mesmo ID após timeout/reconexão.
5. Aplicar o mesmo ciclo à transferência por chunks, mantendo retry seguro de `storeSnapshot()`.
6. Só então implementar journal local durável em `context.globalStorageUri`, com gravação atômica e sem credenciais/tokens.

## Testes de aceitação obrigatórios

- ACK contém sequência apenas depois de commit confirmado.
- Falha/rollback do repositório não produz ACK de sucesso e não remove a operação do cliente.
- Retry idêntico com o mesmo ID recebe a mesma sequência sem duplicar journal.
- Mesmo ID com payload diferente é rejeitado.
- Timeout/desconexão mantém ID e bytes para retry.
- ACK de outra operação/documento não limpa a fila errada.
- Transferência grande só é confirmada depois de `storeSnapshot()` confirmado; retry não duplica nem perde snapshot.
- Regressão: viewer não consegue gravar; limites de payload, rate limit e verificação de sequência continuam ativos.

## Limites e segurança

- O ACK prova persistência no repositório configurado; não prova que outros clientes aplicaram a atualização.
- Não confundir ACK de commit com ACK de entrega de broadcast.
- Não remover `expectedSequence` nem enfraquecer a detecção de réplica desatualizada.
- Não incluir tokens, conteúdo de documentos ou segredos em logs de ACK.
- A implementação deve permanecer atrás de PR e CI; sem merge, deploy ou release automático.

## Estado atual

A inspeção do código confirmou que `RealtimeConnection.sendMessageAsync()` hoje confirma apenas o callback do WebSocket, `DocumentSyncManager.flushPending()` remove o item imediatamente após esse retorno e o servidor deriva o ID de deduplicação do `message.messageId`. O caminho de transferência chama `transferAssembler.complete()` antes de `storeSnapshot()`, então também precisa de confirmação explícita e retry testado.

A implementação atual aplica o contrato acima: ACK pós-commit para updates e transferências, IDs idempotentes preservados no retry, journal local durável, barreiras de shutdown/leave que aguardam ACK e persistência, ACKs vinculados ao socket de origem e erros de transferência correlacionados por UUID. O assembler também aceita replay completo e idêntico de start/chunks após falhas transitórias, sem duplicar reservas ou aceitar bytes conflitantes. Testes unitários e realtime foram adicionados para os caminhos principais; eles não foram executados no HEAD atual devido ao congelamento explícito de CI/CD e à ausência de checkout local nesta sessão. A implementação permanece em branch de preparação, sem merge ou release.