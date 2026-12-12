# Relatório de estado do projeto — 12/12/2026

**Repositório:** [Lvc4br/collaboration-platform](https://github.com/Lvc4br/collaboration-platform)  
**Branch de atualização:** `test/role-downgrade-queued-message-race`  
**PR de trabalho:** [#111](https://github.com/Lvc4br/collaboration-platform/pull/111)  
**Objetivo de produto:** alternativa open-source ao VS Code Live Share, com protocolo/editor desacoplados, VS Code como primeiro cliente, colaboração realtime, hospedagem própria e evolução futura para outros editores.

## 1. Resumo executivo

O projeto avançou muito além da fundação inicial: a cadeia de desenvolvimento inclui sessões autenticadas, presença multi-gateway, edição colaborativa Yjs, persistência PostgreSQL, ACK pós-commit, recuperação local de updates, ordenação do Outbox, resiliência do transporte Upstash, extensão VS Code e piloto de terminal compartilhado com consentimento.

**O estado real continua sendo pré-alpha.** As funcionalidades estão distribuídas em branches e PRs Draft; não estão integradas ao `main`. Não houve merge, deploy de produção, tag ou release 1.0.0.

## 2. Estado da cadeia de PRs

Todas as PRs da cadeia permanecem abertas, Draft e sem merge.

| PR | Escopo | Verificação observada |
|---|---|---|
| [#100](https://github.com/Lvc4br/collaboration-platform/pull/100) | ACK pós-commit, IDs estáveis e retry idempotente | Foundation, Windows extension e VSIX aprovadas no SHA `45f628a68f78c7bba6736ba5dd053b54bd64c3eb` |
| [#101](https://github.com/Lvc4br/collaboration-platform/pull/101) | Journal local durável, fsync/rename atômico e restauração antes de abrir documento | Foundation, Windows extension e VSIX aprovadas no SHA `0f1f276397ab8efd3222f92aac1c4e74a4249650` |
| [#102](https://github.com/Lvc4br/collaboration-platform/pull/102) | Sequência própria por agregado e publicação ordenada do Outbox | Foundation, Windows e VSIX aprovadas no SHA `f49f3e327c5128242b501962fadf6bdf36d937fd`; teste PostgreSQL integrado registrado como aprovado |
| [#107](https://github.com/Lvc4br/collaboration-platform/pull/107) | Corrida de `document.open` com commit em outro gateway e sequência de snapshot | Foundation e Windows aprovadas no SHA `755d03530bfa12d31c5a0c6af0938155a9e94099` |
| [#109](https://github.com/Lvc4br/collaboration-platform/pull/109) | XADD como aceitação durável e PUBLISH best-effort | Foundation, Windows e VSIX aprovadas no SHA `a07eecdaf9b0ec1d4488cc30ca0f9ad1fbf07758` |
| [#110](https://github.com/Lvc4br/collaboration-platform/pull/110) | Polling XREAD independente do handshake SSE | Foundation, Windows e VSIX aprovadas no SHA `276b0a127ba5c343923b3fde75aea5cea920ef8d` |
| [#111](https://github.com/Lvc4br/collaboration-platform/pull/111) | Regressões de autorização e isolamento entre sessões | No SHA `457888dbb6d4ebd0e9dbe66b466708d8134c9664`, as duas verificações consultadas estavam em andamento; conclusão não confirmada |

As aprovações são vinculadas aos SHAs listados. Elas não provam que commits posteriores foram testados nem substituem testes manuais de aceite.

## 3. Capacidades presentes na cadeia de desenvolvimento

### Backend e colaboração
- Protocolo realtime versionado e validado.
- Sessões, convites, papéis e autorização owner/editor/viewer.
- WebSocket autenticado e revalidação de identidade/permissão por mensagem.
- Presença, cursores e seleções em cenários multi-gateway.
- Edição colaborativa baseada em Yjs.
- Persistência PostgreSQL com journal, snapshots e compactação.
- ACK pós-commit e deduplicação por operation ID.
- Ordenação causal do Outbox por agregado.
- Transporte Upstash com aceitação durável via XADD, wakeup Pub/Sub best-effort e polling XREAD independente.

### Extensão VS Code
- Fluxos de iniciar/entrar/sair de sessões.
- Visualizações de sessões e participantes, status e papéis.
- Consentimento explícito para compartilhar workspace e exclusão de caminhos sensíveis.
- Cursores/seleções dos participantes.
- Rotação/renovação de credenciais e reconexão.
- Journal local de updates pendentes em globalStorage, restauração antes de `document.open` e limpeza após ACK.
- Empacotamento VSIX validado nos SHAs históricos acima.

### Capacidades locais e infraestrutura
- Piloto de terminal compartilhado com consentimento e grants de capacidade.
- Docker Compose self-hosted com PostgreSQL, secrets montados, hardening e base TLS/reverse proxy.
- Backup/restore e retenção documentados.

O terminal ainda não equivale a um terminal de produção: não é PTY completo, não possui sandbox de sistema operacional e o relay é limitado ao gateway. Deve permanecer experimental/desabilitado por padrão até fechar essas lacunas.

## 4. Segurança: trabalho adicionado à PR #111

Foram adicionados três cenários de regressão:

1. **Downgrade de papel durante escrita pendente:** o participante começa como editor; sua mensagem fica aguardando consulta autoritativa; o owner altera para viewer; a escrita deve ser recusada com `READ_ONLY`.
2. **Isolamento de documento entre sessões:** duas sessões usam o mesmo `documentId`; a primeira persiste texto; a segunda deve abrir um documento vazio.
3. **Envelope com sessão adulterada:** socket autenticado na sessão A envia uma mensagem declarando sessão B; o servidor deve fechar a conexão com código 1008.

O teste de downgrade também foi reordenado para conectar o convidado e confirmar a presença antes da promoção para editor e da corrida.

**Importante:** os novos testes foram registrados no branch, mas não foram executados localmente nesta atualização. Não declarar aprovação até a execução.

## 5. CI e limitação de recursos

O usuário informou que os recursos/tokens disponíveis para novas execuções de CI estão esgotados até a renovação prevista para o fim do mês. Portanto, não iniciar novas execuções deliberadamente até a autorização/renovação.

Na consulta ao GitHub feita durante este relatório, as verificações para o SHA `457888dbb6d4ebd0e9dbe66b466708d8134c9664` da PR #111 já apareciam como `in_progress` (Foundation e Windows extension). Essa execução já existia; não foi iniciada por este relatório. A conclusão não foi confirmada.

## 6. Bloqueadores para 1.0.0

- [ ] Confirmar o resultado da execução já iniciada para PR #111.
- [ ] Após a renovação, executar a matriz completa de CI em todos os heads finais da cadeia.
- [ ] Executar testes focados de realtime e a suíte completa do servidor.
- [ ] Revalidar persistência e concorrência com PostgreSQL real e múltiplos gateways.
- [ ] Testar reinício real do Extension Host e recuperação de updates não confirmados.
- [ ] Realizar aceite ponta a ponta em dois computadores e redes distintas.
- [ ] Completar revisão de autorização por sessão/workspace, limites, credenciais, caminhos e symlinks para operações reais de filesystem.
- [ ] Executar ensaio operacional de backup/restore, recuperação e runbook.
- [ ] Decidir e documentar o escopo do terminal estável versus experimental.
- [ ] Integrar as PRs na ordem da cadeia, somente após revisão e validação.

## 7. Documentação e estado do main

O `README.md` atualmente presente em `main` ainda descreve principalmente o marco M1 e a arquitetura inicial, sem refletir a evolução das branches. A atualização deste relatório e da roadmap está na branch de desenvolvimento, não em `main`. É necessária uma PR de documentação para atualizar o README sem violar a regra de não editar diretamente a branch principal.

## 9. Restrição operacional confirmada — GitHub Actions e recursos CI/CD

**Atualização confirmada pelo responsável em 12/12/2026:** o projeto está sem tokens/créditos/recursos disponíveis para CI/CD e demais execuções dependentes desses recursos no GitHub. A disponibilidade só deverá retornar no próximo mês (**janeiro de 2027**).

Consequências para o plano de trabalho:
- Não disparar workflows, builds remotos, deploys ou outras ações que consumam esses recursos antes da renovação.
- Não interpretar verificações antigas aprovadas como validação dos commits atuais.
- Verificações que já estavam em andamento devem ser consultadas passivamente; não iniciar novas tentativas.
- Continuar o desenvolvimento por revisão estática, análise de código, documentação, testes adicionados e validações locais que não dependam dos recursos indisponíveis.
- Em janeiro de 2027, confirmar a disponibilidade real antes de retomar CI/CD e então executar primeiro os testes focados, depois a matriz completa.

Esta restrição é um bloqueio operacional temporário, não uma falha técnica do produto. A data é uma previsão informada pelo responsável, não uma confirmação automática de renovação.

## 8. Próximas ações

1. Continuar revisão de segurança e testes de regressão sem disparar CI.
2. Corrigir inconsistências encontradas e manter a roadmap sincronizada.
3. Após renovação, rodar primeiro testes focados, depois a matriz completa.
4. Realizar aceite manual e revisão final antes de qualquer merge/release.

**Conclusão:** a fundação técnica está substancialmente implementada na cadeia de PRs e há resultados históricos de CI aprovados em #100, #101, #102, #107, #109 e #110. Entretanto, o produto ainda não está integrado nem validado como release. A versão 1.0.0 permanece bloqueada pelos testes finais, aceite real, revisão de segurança e integração ordenada.
