# Relatório de auditoria técnica e estado do projeto

**Data:** 11/12/2026  
**Repositório:** `Lvc4br/collaboration-platform`  
**Base auditada:** `feat/vercel-functions-pilot` (head da PR #94: `fee269ea5706e86d83852e32aec1f3ec1a29bda7`)  
**Integração relacionada:** PR #91 (`release/tcc-pilot-0.2.0`, head `20ffc4e1af398f40cf42ace3c33f814532885407`)  
**Natureza:** revisão estática de código, documentação e testes; não é certificação de segurança nem validação de produção.

## 1. Resumo executivo

O projeto avançou além do estado descrito no `main`: a cadeia de branches das PRs #91 e #94 contém sessões autenticadas, convites e papéis, sincronização colaborativa Yjs, persistência PostgreSQL, presença entre gateways, extensão VS Code, infraestrutura self-hosted e um adaptador experimental para Vercel/Upstash.

**Estado correto: PRE-ALPHA / candidato de piloto em branches Draft. Não está pronto para v1.0.0 nem para produção.**

A PR #91 continua Draft e não foi integrada à `main`. A PR #94 continua Draft, baseada na linha de piloto, e não comprova implantação real na Vercel nem operação real com Upstash. O histórico de CI é útil como evidência de testes executados nos commits indicados, mas não substitui testes novos no head atual, aceitação em dois computadores, revisão humana ou implantação real.

## 2. O que existe na linha de desenvolvimento

- Ciclo de sessão, convites com expiração/rotação/revogação e papéis owner/editor/viewer.
- Credenciais de acesso/refresh com rotação e revogação, condicionadas à compatibilidade dos clientes.
- WebSocket autenticado, presença e coordenação multi-gateway via PostgreSQL.
- Edição de texto colaborativa baseada em Yjs, journal, snapshots, compactação e transferências em blocos.
- Extensão VS Code com sessões/participantes, consentimento para compartilhamento de arquivos, cursores/seleções e empacotamento VSIX.
- Base self-hosted com Docker Compose, PostgreSQL, backup/restore e exemplo Caddy/TLS.
- Spike Vercel Functions + Upstash Streams em PR separada, ainda sem aceitação em ambiente real.

Esses itens descrevem a linha de branches, não a branch `main`.

## 3. Bloqueadores técnicos encontrados

### 3.1 Confirmação de persistência e recuperação local — CRÍTICO

Na extensão, o envio WebSocket é tratado como sucesso suficiente para retirar a atualização da fila. Isso confirma o envio ao socket, não o commit no PostgreSQL. O protocolo inspecionado não possui ACK de atualização após commit nem ACK de snapshot após persistência. O estado Yjs e a fila pendente permanecem em memória; não foi identificada persistência durável em `context.globalStorageUri`.

**Impacto:** uma queda de conexão/processo no intervalo entre envio e commit confirmado pode deixar o cliente sem prova de persistência; reiniciar o Extension Host pode perder atualizações ainda não confirmadas. Transferências grandes também precisam preservar o buffer até confirmação de snapshot persistido.

**Correção exigida:** `operationId` estável, ACK pós-commit, repetição idempotente, armazenamento local atômico de snapshots/updates pendentes, ACK de transferência pós-commit e testes de encerramento/reinício/falha.

### 3.2 Sequência e ordenação do outbox — CRÍTICO para modo Upstash

A revisão identificou risco de usar sequência do journal de documento como sequência de eventos do agregado, embora existam eventos distintos (update, compactação, snapshot). Também é necessário impedir que workers concorrentes publiquem eventos posteriores do mesmo agregado antes de eventos anteriores ainda pendentes ou em retry.

**Correção exigida:** alocar sequência monotônica por agregado dentro da mesma transação da mutação e do outbox; garantir ordenação de publicação por agregado; consumidores devem deduplicar por event ID, detectar lacunas e reconciliar com PostgreSQL.

### 3.3 Recibo de snapshot com sequência zero — CRÍTICO

A lógica de snapshot pode registrar `expectedSequence = 0` para documento vazio, enquanto a constraint de recibos da migração correspondente foi identificada como exigindo sequência positiva. Os testes com repositório fake não aplicam necessariamente a constraint real do PostgreSQL.

**Correção exigida:** nova migração aditiva que permita zero apenas onde semanticamente válido, sem reescrever migrações históricas já aplicadas; teste de integração com PostgreSQL real para snapshot inicial, repetição idempotente, reutilização conflitante de transferId e rollback.

### 3.4 Consistência de abertura de documentos entre gateways — ALTO

Foi identificada uma janela de corrida entre carregar estado do PostgreSQL e registrar a entrada/subscrição local do documento. Uma atualização concorrente pode ocorrer nesse intervalo e não ser observada pela nova entrada, deixando o estado servido inicialmente desatualizado.

**Correção exigida:** protocolo de cursor/versão de abertura com registro e reconciliação sem janela perdida; teste determinístico de corrida com dois gateways.

### 3.5 Autorização e confinamento de documentos — ALTO

A revisão identificou necessidade de autorização explícita de documento por sessão/workspace, além de validar o caminho real no filesystem. Hash ou validação sintática do identificador não substitui autorização. Caminhos com symlink precisam ser resolvidos com `realpath` e comparados ao workspace autorizado antes de leitura/escrita.

**Correção exigida:** política de allowlist por sessão e workspace, canonicalização segura, rejeição de symlink/path traversal, teste de acesso cruzado entre sessões e tentativa de escapar do workspace.

### 3.6 Entrega Upstash e wakeup — ALTO para PR #94

Riscos a fechar na integração:
- XADD pode persistir a entrada e PUBLISH falhar depois; retry pode duplicar publicação.
- Cursor inicial `0-0` precisa detectar perda por trimming anterior à primeira leitura.
- Handshake SSE não pode bloquear indefinidamente a prontidão do transporte nem impedir polling de fallback.
- Atividade/cursor/awareness devem ter caminho de distribuição coerente em modo Upstash; gravar apenas em PostgreSQL/NOTIFY não distribui automaticamente esses eventos pelo transporte alternativo.

**Correção exigida:** separar append durável de wakeup best-effort, deduplicar por event ID, cobrir trimming desde cursor inicial, iniciar polling independentemente de SSE e incluir os eventos efêmeros necessários ou documentar explicitamente a limitação.

### 3.7 Operação e recuperação — ALTO

Ainda faltam aceitação real em dois computadores, teste de falha/retomada de gateway, carga sustentada, observabilidade, ensaio de backup/restore e comprovação de implantação real. O cron de dispatch e limites por execução precisam ser testados em ambiente Vercel real.

## 4. Limitações de segurança que devem permanecer explícitas

- O projeto continua pre-alpha e não deve receber workspaces, credenciais ou dados sensíveis de produção.
- O terminal compartilhado é um piloto por pipes, não PTY; executa com permissões normais do usuário host e o workspace é apenas diretório inicial, não sandbox.
- O relay de terminal é limitado ao mesmo gateway. O terminal deve continuar desabilitado no entrypoint Vercel e excluído de uma release estável geral.
- Manter `COLLABORATION_CREDENTIAL_REFRESH_ENABLED=false` até todos os clientes suportados serem compatíveis.
- Não habilitar produção, secrets, serviços pagos, banco remoto, projeto Vercel ou recursos Upstash sem aprovação explícita e validação de custo/segurança.

## 5. Plano de correção priorizado

| Prioridade | Entrega | Critério de aceite |
|---|---|---|
| P0 | ACK pós-commit + persistência local + recuperação de updates/snapshots | Testes de queda antes/depois do commit, reinício do Extension Host, retry idempotente e recuperação sem perda |
| P0 | Constraint de recibo de snapshot para sequência zero | Teste PostgreSQL real de snapshot inicial e idempotência |
| P0 | Sequência monotônica e ordenação outbox por agregado | Testes com workers concorrentes, retry, lease expirada e publicação duplicada |
| P1 | Corrida de document.open entre gateways | Teste determinístico sem lacuna de atualização |
| P1 | Autorização de documento e proteção realpath/symlink | Testes de sessão cruzada, path traversal e symlink |
| P1 | Robustez Upstash/SSE/trim/presence | Testes de falha parcial XADD/PUBLISH, cursor inicial, SSE travado e dois gateways |
| P1 | Aceitação operacional | Dois computadores, implantação preview real, backup/restore e reconexão após falha |
| P2 | Segurança/abuso/carga/observabilidade | Testes sustentados, métricas, alertas, revisão de ameaças e ensaio de recuperação |

## 6. Política de release

Não criar tag `v1.0.0`, não alterar versões dos manifests e não declarar estabilidade até:
1. todos os P0 e P1 aplicáveis estarem corrigidos e cobertos;
2. CI verde no commit candidato exato;
3. instalação VSIX reproduzível em duas máquinas;
4. aceitação manual de colaboração, desconexão, reconexão e recuperação;
5. revisão de segurança e documentação de deployment/backup/restore;
6. decisão explícita sobre o escopo do terminal (recomendação: excluído do v1.0.0);
7. política de versões alinhada entre extensão, servidor, workspace e tags.

Janeiro de 2027 pode ser uma meta agressiva de planejamento, não uma garantia de conclusão.

## 7. Escopo desta atualização no GitHub

Esta atualização registra o estado auditado em documentação numa branch própria. Não modifica `main`, não integra PR #91 ou #94, não altera código de runtime, não executa deploy e não cria recursos externos. Os achados são revisão estática e devem ser convertidos em correções e testes antes da release.

## 8. Referências internas

- PR #91 — integração do candidato de piloto: https://github.com/Lvc4br/collaboration-platform/pull/91
- PR #94 — avaliação Vercel/Upstash: https://github.com/Lvc4br/collaboration-platform/pull/94
- Arquitetura: [../architecture/overview.md](../architecture/overview.md)
- Roadmap: [../roadmap/README.md](../roadmap/README.md)
- Deployment self-hosted: [../deployment/tcc-pilot.md](../deployment/tcc-pilot.md)
- Deployment Vercel: [../deployment/vercel-functions-pilot.md](../deployment/vercel-functions-pilot.md)
