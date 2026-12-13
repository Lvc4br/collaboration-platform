# ADR: recuperação durável de atualizações locais de documentos

- **Status:** Accepted — implemented on the current preparation branch; runtime and manual acceptance remain pending.
- **Data:** 2026-12-11
- **Dependência:** PR #100 — ACK pós-commit.

## Contexto

A fila Yjs em memória sobrevive a uma desconexão enquanto o Extension Host permanece ativo, mas não sobrevive a encerramento/crash/reload. O cliente precisa guardar operações ainda não confirmadas antes de enviá-las e removê-las somente depois do ACK do servidor.

## Decisões

1. Usar exclusivamente `context.globalStorageUri.fsPath` para a fila local da extensão. Não usar `globalState` para bytes de documentos e nunca gravar access/refresh tokens neste armazenamento.
2. Persistir somente operações pendentes, não cópias completas dos documentos. Cada registro contém `operationId` estável e bytes Yjs em Base64.
3. Derivar o nome do arquivo de SHA-256 de `[sessionId, documentId]`; não usar caminhos ou nomes de arquivos do workspace para compor o caminho local.
4. O formato tem `schemaVersion`, IDs de sessão/documento, data de atualização e lista de operações. Validar formato, UUID, Base64 e limite de 16 MiB na leitura e escrita.
5. Gravar em arquivo temporário exclusivo com permissão restrita, sincronizar o arquivo e fazer rename atômico. Não sobrescrever o arquivo anterior até o novo conteúdo estar completo.
6. Restaurar operações e aplicá-las ao Y.Doc com uma origem de transação própria antes de enviar `document.open`. Isso impede que a recuperação seja tratada como nova edição local.
7. O envio fica bloqueado até a gravação do journal terminar. Após ACK, remover a operação da fila e persistir a nova fila; se a remoção falhar, o retry idempotente é seguro.
8. Arquivo corrompido ou incompatível falha fechado: não descartar silenciosamente operações nem abrir o documento como se estivesse sincronizado. Exibir erro acionável e preservar o arquivo para diagnóstico.
9. Fechar o documento ou desligar o realtime não apaga pendências. O journal é removido apenas quando a fila daquele documento fica vazia após ACK.

## Formato lógico

```json
{
  "schemaVersion": 1,
  "sessionId": "uuid",
  "documentId": "workspace-relative-id",
  "updatedAt": "ISO-8601",
  "operations": [
    { "operationId": "uuid", "updateBase64": "..." }
  ]
}
```

## Testes de aceitação

- Round-trip de bytes e operationId.
- Isolamento entre sessões/documentos.
- Arquivo temporário e substituição atômica, incluindo Windows.
- Journal vazio remove arquivo; reinício restaura IDs e bytes.
- JSON inválido, schema desconhecido, Base64 inválido, UUID inválido e excesso de tamanho falham sem apagar o arquivo.
- Crash/restart antes do ACK repete o mesmo operationId; crash depois do commit mas antes de limpar local repete e recebe ACK idempotente.
- Falha de gravação impede envio; falha ao limpar após ACK mantém journal antigo e retry seguro.
- Tokens e credenciais nunca aparecem nos arquivos.

## Limitações

A gravação assíncrona ainda cria uma janela curta entre o evento de edição e a conclusão do fsync do journal. O envio só começa após persistência local, mas um encerramento abrupto nessa janela pode exigir recuperação adicional do arquivo de trabalho. O aceite manual em dois computadores e o teste real de encerramento/reinício do Extension Host continuam obrigatórios.


## Implementação entregue na branch de desenvolvimento

O `DocumentRecoveryStore` grava operações Yjs pendentes no `globalStorageUri`, valida schema/UUID/Base64/limites, usa escrita atômica e preserva o journal em falhas. A extensão restaura as operações antes de abrir o documento, remove-as apenas após ACK do servidor e oferece exportação/importação controlada para recuperação manual. As barreiras de leave, disable sync e deactivate aguardam flushes, ACKs em voo e a persistência do journal posterior ao ACK. O caminho de importação é restrito à sessão atual e não sobrescreve journals existentes.

Foram adicionados testes para round-trip, corrupção, limites, recuperação e barreiras. A execução real no HEAD atual e o aceite manual de reinício do Extension Host em dois computadores permanecem pendentes; os testes não foram declarados como aprovados nesta atualização.


## Leave-session safety behavior

Before revoking membership, the extension attempts to flush active pending operations and counts the remaining journal entries for the current session, including closed documents. The owner can export recovery or explicitly leave with unacknowledged edits; the latter preserves the journal locally and records an offline recovery marker if edits remain after the server accepts departure. Finishing local cleanup never deletes recovery journals. The extension warns that unacknowledged edits cannot be sent to a session after the server has revoked membership.
