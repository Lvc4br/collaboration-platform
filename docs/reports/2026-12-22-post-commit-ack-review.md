# Revisão do caminho de ACK pós-commit — 22/12/2026

## Escopo

Revisão estática do caminho de atualização de documentos na PR #100, head observado:

`45f628a68f78c7bba6736ba5dd053b54bd64c3eb`

Arquivos analisados:
- `apps/server/src/realtime.js`
- `apps/vscode-extension/src/document-sync.js`
- `apps/vscode-extension/src/extension.js`
- `packages/protocol/src/index.js`
- `apps/vscode-extension/test/document-sync.test.mjs`
- `apps/server/test/realtime.test.mjs`

Não foram executados testes nem workflows. Esta revisão é estática e não autoriza merge.

## Fluxo confirmado

1. O cliente gera um `operationId` UUID e mantém os bytes da atualização em `entry.pendingUpdates`.
2. `DocumentSyncManager.flushPending` envia a primeira operação pendente e só remove a entrada da fila quando `sendDocumentUpdate` retorna `true`.
3. A extensão registra a espera em `pendingDocumentAcks` antes de enviar a mensagem.
4. O servidor valida a atualização em documento temporário, chama `documentRepository.appendUpdate` e só depois envia `document.update.ack`.
5. O ACK contém `documentId`, `operationId` e `serverSequence`.
6. A chave de idempotência é derivada de participante + `operationId`; a repetição com o mesmo ID pode recuperar o resultado durável original.
7. Se a conexão fecha, os ACKs pendentes são resolvidos como não confirmados; a reconexão e a sincronização do documento podem disparar nova tentativa com a mesma operação pendente.

Esse desenho evita remover uma alteração local apenas porque o frame foi enviado. A confirmação é posterior ao append durável.

## Achado P1 — timeout de ACK não agenda retry por conta própria

**Arquivos e pontos relevantes:**
- `apps/vscode-extension/src/extension.js`: `waitForDocumentAck` usa timeout de 15 segundos e resolve `false` após remover a espera do mapa.
- `apps/vscode-extension/src/document-sync.js`: `flushPending` interrompe o loop quando o envio retorna `false`; a atualização permanece na fila.
- `apps/vscode-extension/test/document-sync.test.mjs`: o teste de retry chama `flushPending(entry)` manualmente para provocar a segunda tentativa.

**Cenário:**
1. O servidor persiste a atualização.
2. O ACK se perde, atrasa mais que 15 segundos ou não chega ao cliente.
3. O WebSocket permanece aberto.
4. `waitForDocumentAck` resolve `false`; `flushPending` mantém a atualização, como deve.
5. Não há timer de retry no `DocumentSyncManager` nem uma nova tentativa agendada pelo timeout.
6. Se não houver outra edição local, reconexão ou evento que invoque `flushPending`, a atualização pode permanecer pendente indefinidamente, mesmo que o servidor já a tenha persistido.

**Impacto:** disponibilidade/convergência. O dado local não é descartado, mas a convergência deixa de ser eventual em um socket que continua aberto. O usuário pode acreditar que a sincronização está em andamento quando a fila está parada.

**Correção recomendada:**
- Adicionar retry controlado por documento/operação no `DocumentSyncManager`.
- Reutilizar exatamente os mesmos bytes, `operationId` e sequência lógica; não gerar uma nova chave para retry.
- Usar backoff exponencial com jitter e limites configuráveis.
- Revalidar conexão e papel antes de cada tentativa.
- Cancelar timer em ACK, fechamento do documento, encerramento da sessão e `stop()`.
- Não descartar a operação após esgotar tentativas; manter estado pendente visível e permitir retomada.
- Cobrir o caso de ACK perdido com socket ainda aberto, garantindo que o retry idempotente conclua sem duplicar evento durável.
- Cobrir também ACK atrasado depois que um retry já foi iniciado, para evitar duas esperas concorrentes para o mesmo `operationId`.

O servidor já possui a base de idempotência necessária para que o retry use a mesma chave. A implementação deve preservar esse contrato.

## Pontos positivos observados

- ACK separado de confirmação de envio de frame.
- ACK emitido após append durável.
- Atualização permanece pendente até ACK.
- Rejeição explícita `document.update.rejected` mantém a operação pendente.
- Reutilização de `operationId` é coberta por teste de retry manual.
- Fechamento do socket resolve esperas pendentes como não confirmadas.
- Protocolo valida a estrutura de ACK e a sequência do servidor.

## Dependências e limitações

- A PR #100 ainda não contém a reconciliação de abertura entre gateways adicionada depois na PR #107; não confundir este achado com a correção dessa corrida.
- A recuperação após reinício do Extension Host depende da PR #101.
- A ordenação durável depende da PR #102.
- O comportamento completo deve ser reavaliado no head combinado #111, não apenas no head isolado de #100.
- É necessária validação em execução real após a liberação de recursos de CI/CD.

## Estado e próximo passo

- Achado registrado como P1; não corrigido nesta revisão.
- Nenhum código de runtime foi alterado nesta atividade.
- Nenhum teste foi executado.
- Próxima implementação recomendada: retry automático com backoff no cliente, mantendo idempotência e adicionando teste para ACK perdido com socket ainda aberto.
