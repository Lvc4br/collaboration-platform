# Auditoria de consolidação da cadeia de Pull Requests — 22/12/2026

## Objetivo e limites

Esta auditoria registra a topologia observada das PRs #99–#111 do repositório `Lvc4br/collaboration-platform`, identifica linhas paralelas/sobrepostas e propõe uma ordem segura de consolidação.

- Branch de trabalho deste relatório: `prep/marketplace-package-fixes`.
- Nenhuma PR foi mesclada, fechada ou retargeteada durante a auditoria.
- Nenhuma branch foi apagada ou reescrita.
- Nenhum workflow, build, pacote VSIX ou deploy foi disparado.
- Os dados abaixo refletem os metadados e diffs consultados em 22/12/2026; devem ser atualizados antes de qualquer merge, pois heads podem avançar.

## Resumo executivo

A cadeia não é uma sequência linear simples. Há duas ramificações paralelas com implementações sobrepostas:

1. A correção de corrida de abertura entre gateways aparece em #106 e #107, ambas partindo do mesmo head de Outbox (#102). Os patches funcionais de `apps/server/src/realtime.js` são essencialmente iguais; os testes diferem em detalhes de sequência e posicionamento. #107 é a linha canônica porque a PR #109 usa seu head como base.
2. A correção de falha do Pub/Sub após `XADD` aparece em #108 e #109. O patch de runtime e o teste são iguais; #109 inclui atualização de documentação e está baseado em #107. #108 é a linha alternativa antiga.

A linha de integração preferencial identificada é:

```text
#100 ACK pós-commit
  └── #101 recuperação local durável
        └── #102 ordenação do Outbox
              └── #107 reconciliação de document.open entre gateways
                    └── #109 XADD durável + wakeup Pub/Sub best-effort
                          └── #110 polling XREAD independente do handshake SSE
                                └── #111 regressões de autorização e isolamento
```

#99 é um ADR/contrato documental relacionado ao ACK, mas não é a base Git direta de #100. Deve ser preservada como decisão arquitetural e conferida com a cópia do ADR incluída em #100.

#106 e #108 não devem ser adicionadas à linha canônica se #107 e #109 forem mantidas. #103, #104 e #105 estão fechadas e representam tentativas anteriores; não devem ser reabertas nem integradas sem uma nova justificativa técnica.

## Inventário das PRs

| PR | Branch head | Base declarada | Alteração observada | Decisão de consolidação |
|---|---|---|---|---|
| #99 | `feat/post-commit-document-ack` | `docs/project-state-followup-2026-12-11` | ADR de contrato ACK + roadmap/relatório; 3 arquivos | Preservar decisão; comparar ADR com cópia em #100 |
| #100 | `feat/post-commit-document-ack-runtime` | `fix/snapshot-zero-sequence-receipts` | ACK durável no protocolo, servidor e extensão; 10 arquivos | Primeiro bloco funcional da cadeia |
| #101 | `feat/durable-document-recovery` | #100 | Journal local, restauração e testes; 8 arquivos | Integrar depois de #100 |
| #102 | `fix/outbox-per-aggregate-ordering` | #101 | Sequência por agregado e ordenação do Outbox; 7 arquivos | Integrar depois de #101 |
| #103 | tentativa anterior de corrida | — | tentativa fechada | Histórico apenas |
| #104 | tentativa anterior de corrida | — | tentativa fechada | Histórico apenas |
| #105 | tentativa anterior de corrida | — | tentativa fechada | Histórico apenas |
| #106 | `fix/document-open-cross-gateway-race-v4` | #102 | Reconciliação de réplica; 4 arquivos | Alternativa sobreposta; não escolher se #107 for canônica |
| #107 | `fix/cross-gateway-open-and-snapshot-sequence` | #102 | Mesmo núcleo de reconciliação + regressão ajustada; 2 arquivos | Preferir como linha canônica |
| #108 | `fix/upstash-durable-publish-wakeup-fallback` | #106 | XADD durável e PUBLISH best-effort; 2 arquivos | Alternativa antiga; não integrar se #109 for canônica |
| #109 | `fix/upstash-publish-fallback-v2` | #107 | Mesmo patch de transporte, testes e documentação; 4 arquivos | Preferir como linha canônica |
| #110 | `fix/upstash-polling-independent-of-sse` | #109 | Polling independente do handshake SSE; 4 arquivos | Integrar depois de #109 |
| #111 | `test/role-downgrade-queued-message-race` | #110 | Testes de downgrade, isolamento e envelope cross-session + documentação; 4 arquivos | Último bloco da cadeia observada; exige validação integral |

## Detalhes e riscos por bloco

### #99 e #100 — contrato e implementação do ACK

- #99 contém apenas documentação: ADR do ACK pós-commit, referência no roadmap e atualização do relatório.
- #100 contém implementação no protocolo, servidor e extensão, além de testes e cópia do ADR/relatório.
- A base Git de #100 não é a branch de #99. Portanto, a existência de #99 não significa que #100 a tenha como ancestral.
- Antes de integrar, comparar o conteúdo do ADR de #99 com `docs/architecture/adr-document-update-post-commit-ack.md` presente em #100. Preservar a versão mais completa sem duplicar ou sobrescrever evidências históricas.

### #101 — recuperação local

A PR adiciona `document-recovery-store.js`, testes do journal e integração com o fluxo de sincronização. Sua base é exatamente o head de #100 observado nesta auditoria. A sequência é coerente: primeiro ACK durável no servidor, depois retenção local até ACK e restauração após reinício.

O aceite real do Extension Host e em duas máquinas continua sendo um gate separado; testes automatizados não substituem esse aceite.

### #102 — ordenação do Outbox

A PR altera repositórios de documento e Outbox e testes correspondentes. O objetivo é manter sequência monotônica por agregado/documento e impedir que eventos posteriores ultrapassem um predecessor não publicado.

O histórico documental menciona execução PostgreSQL real aprovada no head `f49f3e327c5128242b501962fadf6bdf36d937fd`. Essa evidência é específica daquele SHA; deve ser revalidada se a branch mudar.

### #106 versus #107 — duplicação da correção de corrida

As duas PRs têm a mesma base declarada, `f49f3e327c5128242b501962fadf6bdf36d937fd`, e ambas alteram:

- `apps/server/src/realtime.js`
- `apps/server/test/realtime.test.mjs`

O patch de produção introduz a barreira `entry.ready`, registra a réplica antes da leitura autoritativa de reconciliação e faz chamadas concorrentes aguardarem a prontidão. Isso fecha a janela em que um commit remoto poderia ocorrer entre a leitura inicial e o registro da réplica local.

As duas versões têm testes determinísticos semelhantes, mas há diferenças no valor de `clientSequence` e no local do teste. Não se deve combinar manualmente os dois patches sem uma nova análise do contrato de sequência do cliente.

**Escolha recomendada: #107.** A PR #109 é baseada no head de #107, enquanto #108 está baseada em #106. A linha #107 → #109 → #110 → #111 é a única que preserva a cadeia downstream observada.

### #108 versus #109 — duplicação da tolerância a falha de wakeup

Ambas alteram o mesmo transporte e o mesmo teste:

- `packages/persistence/src/upstash-stream-transport.js`
- `packages/persistence/test/upstash-stream-transport.test.mjs`

A mudança torna `XADD` o ponto de aceitação durável e trata `PUBLISH` como otimização de wakeup. Uma falha no Pub/Sub não deve sinalizar falha da operação depois que o evento já foi gravado no stream, evitando retry que gere duplicata.

**Escolha recomendada: #109.** Ela está baseada em #107 e inclui atualizações documentais. #108 é uma linha anterior sobre a implementação alternativa de #106.

### #110 — polling independente do SSE

A PR modifica o transporte Upstash e testes para impedir que um handshake SSE travado bloqueie o polling durável `XREAD`. É dependente diretamente de #109. Deve ser avaliada em conjunto com o ciclo de vida do listener, cancelamento, fechamento e recuperação após falhas.

### #111 — regressões de autorização

A PR adiciona cobertura para:
- escrita enfileirada seguida de downgrade de editor;
- isolamento de documentos entre sessões;
- rejeição de envelope que declara sessão diferente da sessão autenticada no socket.

O diff observado é composto por testes realtime e documentação; não há alteração de runtime listada no diff da PR. Isso é útil como regressão, mas os testes precisam executar contra a implementação final consolidada.

**Divergência documental:** o relatório anterior citava o head histórico `457888dbb6d4ebd0e9dbe66b466708d8134c9664`, mas o head atual observado para #111 é `fa32824d14452e15149ad02dc913d4bd50e5e5e1`. Relatórios e roadmap devem sempre identificar o SHA ao qual cada evidência se aplica.

## Ordem segura proposta

1. Congelar os heads atuais para revisão e registrar novos SHAs antes de qualquer ação.
2. Revisar #100 e a decisão #99; confirmar que o ADR está preservado e que o contrato de ACK é compatível.
3. Integrar #100 somente após revisão e CI permitida.
4. Integrar #101 sobre #100 e executar testes de recuperação.
5. Integrar #102 sobre #101 e executar integração PostgreSQL.
6. Escolher #107 para a correção de corrida; não integrar #106 em paralelo.
7. Integrar #109 sobre #107; não integrar #108 em paralelo.
8. Integrar #110 sobre #109.
9. Integrar #111 sobre #110.
10. Atualizar roadmap, changelog e release-readiness com os SHAs efetivamente integrados e evidências de teste.
11. Somente depois avaliar as PRs seguintes e o caminho de release.

Esta ordem é uma recomendação de consolidação, não uma autorização para mesclar. Nenhuma integração deve acontecer sem revisão de diff, checks válidos, autorização explícita e confirmação de que os recursos de CI/CD foram liberados.

## Critérios obrigatórios antes de cada merge

- Head e base da PR não mudaram desde a revisão.
- Diff completo revisado; sem arquivos inesperados.
- Nenhuma credencial, segredo ou dado de workspace nos logs/testes.
- Testes unitários e de integração executados no SHA exato.
- Testes PostgreSQL/Redis reais quando o recurso depender deles.
- CI aprovada no SHA exato quando os recursos forem liberados.
- Compatibilidade do protocolo e migrações revisadas.
- Documentação e roadmap atualizados com evidência rastreável.
- Sem merge de branch agregada ou de tentativa substituída.

## Limitações desta auditoria

A auditoria comparou metadados das PRs, lista de arquivos, commits e patches expostos pela API do GitHub. Não executou código, não fez checkout local, não avaliou todos os arquivos completos de runtime, não executou testes e não validou infraestrutura real. Portanto, identifica sobreposição e dependências observáveis, mas não substitui revisão de código linha a linha nem CI.

## Estado final desta atividade

- Auditoria documental criada na branch de preparação.
- Nenhuma PR mesclada ou fechada.
- Nenhuma branch apagada ou reescrita.
- Nenhum workflow ou build executado.
- Próxima atividade recomendada: revisão linha a linha de #100–#102, começando pelo contrato ACK e seu caminho de persistência, antes de qualquer integração.
