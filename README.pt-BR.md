# JEV Orchestrator

[English](README.md) · Português (Brasil)

Oi! (^_^)/ Este é um MOD (plugin) do Claude Code que passa cada spawn de `Agent` pelo JEV (TypeSafe),
para o JEV escolher por você o modelo (haiku, sonnet, opus), o effort e o perfil de tools de cada subagente.

## Instalação

Começar leva só dois comandos. Numa sessão do Claude Code:

```
/plugin marketplace add hiyoku/jev-orc
/plugin install jev-orchestrator@jev-orc
```

O segundo comando abre os detalhes do plugin, é só escolher o escopo que preferir (usuário, projeto ou local). Depois configure sua chave do JEV (próxima seção) e pronto! (^o^)b

## Uso

### Como funciona

Você não chama o JEV diretamente. Com o plugin ligado, todo spawn de `Agent` dos agentes no escopo (`agentScope`: por padrão os agentes do próprio Claude Code, ou todos) passa antes pelo JEV, que lê o texto da tarefa e escolhe o modelo, o effort e o perfil de tools daquele subagente. Se o JEV estiver indisponível, o spawn roda mesmo assim (sonnet · medium). A seção [Fluxo](#fluxo) tem o diagrama, e o `/jev-orc` liga e desliga.

O plugin traz também duas skills que aproveitam isso ao máximo: `plan` corta um pedido em atividades e `run` leva cada uma por um planejador, um ou mais implementadores e um revisor que testa o resultado. Os briefings do planejador são pequenos e mecânicos, do tipo que o JEV manda para o modelo mais barato (haiku). Cada atividade custa pelo menos três subagentes; para um pedido muito pequeno, peça direto ao Claude.

### Plan

`/jev-orchestrator:plan <pedido>` transforma um pedido numa pasta `docs/dev/NNN_<DescricaoCurta>/` com:

- `prompt.md`: objetivo, contexto, restrições, critérios de pronto, a tabela de atividades e as ondas de execução (quais atividades rodam em paralelo);
- um arquivo por atividade (`01_<nome>.md`, `02_<nome>.md`, ...): uma entrega verificável, com implementação e testes juntos, seus requisitos, critérios de aceite numerados, as ADRs do projeto que se aplicam e os comandos de teste. Ele diz o que e por quê; o código exato é decidido no `run`.

Ele só escreve arquivos; nada é executado. O plano é para ficar local: adicione `docs/dev/` ao seu `.gitignore`.

**Dica: escreva o pedido com uma IA.** O plano é tão bom quanto a entrada. Antes de chamar `/jev-orchestrator:plan`, peça a qualquer assistente de IA (Claude, ChatGPT, ...) para transformar sua ideia num pedido completo: objetivo, quais arquivos ou áreas estão envolvidos, o que não pode mudar e como conferir que ficou pronto. Cole esse texto como argumento:

```
/jev-orchestrator:plan Adicionar a flag --json ao comando export. Arquivos: src/cli/export.ts e seu teste. A saída padrão não muda. Pronto quando `npm test` passar e `export --json` imprimir JSON válido.
```

Leia o `prompt.md` e as atividades geradas antes de rodar, sobretudo os critérios de aceite, que decidem a aprovação; editar é barato, consertar uma execução errada não é.

### Run

`/jev-orchestrator:run <NNN>` executa o plano `docs/dev/NNN_*/` (sem número, o mais recente):

1. Lê o `prompt.md` e segue a seção Execution, onda por onda.
2. Cada atividade de uma onda passa por três papéis, todos subagentes roteados pelo JEV (nenhum modelo ou effort é definido à mão):
   - o **planejador** lê o código e as ADRs e escreve os briefings;
   - um **implementador** por briefing faz a mudança e roda a verificação;
   - o **revisor** lê o diff real, roda os testes e confere cada critério de aceite e cada ADR. Ele é instruído a não editar, não impedido: não recebe ferramentas de edição, mas o shell ainda consegue escrever arquivos.
3. Se o revisor pede mudanças, um novo implementador corrige os achados e a revisão roda de novo, até 3 rodadas no total. Depois da terceira, a atividade falha: o diff fica na árvore, sem commit, e você vê os achados pendentes.
4. Se um requisito contradiz outro ou uma ADR, ou se uma decisão é sua, a atividade para e pergunta a você.
5. O que depende de uma atividade que falhou ou parou é pulado; o resto continua. A suíte completa de testes roda antes da primeira onda, para saber o que já falhava, e no fim de cada uma.
6. No fim você recebe um relatório por atividade (aprovada, falhou, bloqueada ou pulada) com as rodadas usadas, os testes rodados e os achados pendentes. Commits só acontecem depois da aprovação, e só quando o plano ou você pedir. Uma atividade que mexeu em um arquivo que você já tinha alterado, ou que outra atividade sem commit também alterou, ou que depende de uma atividade cujas edições ficaram sem commit, fica sem commit e você é avisado, e um push ou uma PR que deveria publicá-la é pulado.

Atividades só de git (branch, push, PR) ou só de relatório não passam pelo ciclo. Planos escritos antes da 0.4.1 continuam rodando: os arquivos de tarefa já são os briefings, então o planejador é pulado, e, depois da rodada inicial, a suíte completa só roda uma vez, após a última onda que edita arquivos e antes de qualquer commit.

Atividades que editam arquivos precisam de um repositório git. O diff do revisor não mostra arquivos ignorados pelo git nem mudanças sem commit dentro de um submódulo; o relatório avisa quando uma atividade mexeu em um deles.

```
/jev-orchestrator:run 001
```

## Fluxo

```mermaid
flowchart LR
  A["Agent (tool.call)"] --> B{"mode e tipo<br/>interceptados?"}
  B -- nao --> Z["passa intocado"]
  B -- sim --> C["JEV decide"]
  C -- falhou --> F["fallback<br/>(sonnet · medium)"]
  C --> D["tool.call repassa a chamada sem mudança"]
  F --> D
  D --> E["agent.spawn aplica<br/>model + perfil de tools"]
  E --> G["turn.step aplica o effort<br/>em todo passo"]
```

- `tool.call` (Agent) consulta o JEV e repassa a chamada sem mudança, porque o modo automático recusa uma chamada mudada depois da revisão.
- `agent.spawn`, correlacionado por `tool_use_id`, aplica o modelo e o perfil de tools, e mostra a tarefa sem `[jev]`. O modo automático não vê essa troca; um agente `Explore`, que só lê, nunca recebe as tools de edição.
- `turn.step` aplica o effort em todo passo daquele agente, pelo `agentId`. Depois de um reload do plugin (mudança de opção), os agentes já em execução voltam ao próprio effort.
- Um spawn roteado com a descrição `[jev] NN planner: ...` ou `[jev] NN reviewer: ...` recebe um perfil
  sem as tools de edição (Edit, Write, NotebookEdit), seja qual for a resposta do JEV e também no
  fallback. O revisor sempre recebe o shell, e `[jev] NN implementer: ...` sempre recebe edição e shell. Isso não é um sandbox: um perfil com shell ainda consegue escrever arquivos.
- Fail-open: o MOD só nega um spawn acima do seu próprio `maxAgents`. Se o JEV falha (chave ausente, timeout, rede, `http_*`),
  após até 3 novas tentativas quando elas podem ajudar, o spawn segue em sonnet · medium (limitado por `maxModel`/`maxEffort`) e o motivo vai para o log.

## Chave do JEV

O Claude Code oferece o diálogo de opções do plugin quando ele é habilitado pela primeira vez:
preencha **JEV API key (TypeSafe or OpenRouter)** (`typesafeApiKey`). Para definir ou trocar depois, abra
`/plugin` → **Installed** → `jev-orchestrator` → **Configure options**.

O campo é `sensitive`: a chave fica no armazenamento seguro do sistema (Keychain no macOS), não no
`settings.json`, e não aparece no `/config`. Com o campo vazio, vale a variável de ambiente
`TYPESAFE_API_KEY` (ou `JEV_API_KEY`) de quem executa o `claude`. A chave nunca vai para o log, a
status line, os toasts ou as mensagens de erro. Sem chave nenhuma, todo spawn roteado cai no
fallback (com um toast).

**Pelo OpenRouter:** o OpenRouter hospeda o JEV com a mesma API System One. Coloque uma chave do
OpenRouter em `typesafeApiKey` e defina **JEV endpoint** (`jevEndpoint`) como
`https://openrouter.ai/api/v1/systemone`. O endpoint precisa ser https, porque a chave vai junto em
toda chamada.

A versão do JEV é fixa, para uma versão nova não mudar o roteamento sozinha: `jev-1.14.0`, ou
`typesafe/jev-1.14` quando o endpoint é o do OpenRouter.

## Modos

| `mode` | Comportamento |
|---|---|
| `auto` (padrão) | o JEV decide cada spawn dos agentes no escopo (`agentScope`)|
| `off` | desligado; a status line mostra `jev OFF` |
| `explicit` | só roteia spawns cuja `description` começa com `[jev]` (o marcador é removido) |

Ligar e desligar pelo comando `/jev-orc`:

| Comando | Efeito |
|---|---|
| `/jev-orc` | alterna `auto` ⇄ `off` (de `explicit` vai para `off`) |
| `/jev-orc on` / `off` / `explicit` | grava `auto` / `off` / `explicit` |
| `/jev-orc status` | mostra o modo e a status line, sem gravar |
| `/jev-orc history` | lista a economia das últimas 10 sessões, da mais recente; o histórico fica guardado entre sessões |

Para escolher `model`/`effort` à mão, desligue com `/jev-orc off`; vale a partir do próximo spawn.

Ou: `/config`, linha `jev-orchestrator.mode`; ou nas settings:

```json
{ "pluginConfigs": { "jev-orchestrator": { "options": { "mode": "off" } } } }
```

Todos os campos estão em [docs/configuration.pt-BR.md](docs/configuration.pt-BR.md).

**Atenção:** num spawn roteado, o MOD sobrescreve o `model` e o `effort` passados à mão. Para
escolher manualmente, desligue (`mode=off`) ou use `explicit` e chame sem o marcador `[jev]`.
`maxModel`/`maxEffort` limitam o que o JEV pode escolher. O `maxEffort` também limita o effort dos
seus próprios prompts (o agente principal) quando `mode` não é `off`, mesmo com `mainEffort` desligado.

Os agentes rodam em paralelo sem limite. Para limitar quantos rodam ao mesmo tempo, defina `maxAgents`:
acima dele o disparo é recusado, e o Claude espera um terminar antes de tentar de novo.

## Status line

Fora do terminal (no app desktop), o status é uma faixa de uma linha acima do campo de mensagem, nas
cores do tema e sem ícones Nerd Font: modo (`jev ON`/`jev OFF`), última rota, tokens e custo,
comparação (`-74% vs opus`: verde quando economiza, cor de aviso quando custa mais), total de todas as
sessões e o effort do seu prompt. Parte sem dado não aparece; em janela estreita some primeiro o
total, depois a rota. Sem terminal conectado, o texto da status line é limpo. `showStatus: false`
esconde os dois.

O resto desta seção descreve a linha do terminal; `statusStyle` só vale nele.

Por padrão (`statusStyle: nerd`) cada parte ganha um ícone Nerd Font e as partes são separadas por
`│`: ligado, rota, tokens, custo, comparação, total e effort. Exige uma Nerd Font no terminal; sem ela
os ícones aparecem como quadrados. `statusStyle: plain` é texto puro, sem ícones, e é o que os
exemplos abaixo mostram:

```text
jev ON · haiku·low·t-read · 42k tok $0.08 · vs opus/high ~$0.31 (-74%) — high
jev OFF — high
```

Logo ao iniciar, antes de qualquer subagente ser roteado, ela é mais curta (é normal):

```text
jev ON · prompt·medium — medium
```

O resto aparece assim que o primeiro subagente for roteado. Ainda não apareceu? Dispare um `Agent` e veja crescer (^_^)

- `haiku·low·t-read`: último roteamento (modelo, effort, perfil); em falha, `fallback (<motivo>)`.
- `42k tok $0.08`: tokens e custo real dos agents roteados na sessão (no `nerd`, tokens e custo são
  dois segmentos).
- `vs opus/high`: o modelo de comparação e o effort. Por padrão (`compareModel: auto`) é o modelo do
  usuário; o effort fica `?` até o MOD ver um turno do loop principal. Com um `compareModel` fixo
  (`haiku`, `sonnet`, `opus`, `fable`) o rótulo mostra só o nome, ex. `vs fable`. Muda só o preço de
  comparação da status line, não o roteamento.
- `~$0.31 (-74%)`: **estimativa**. O contrafactual são os mesmos tokens no modelo de comparação (padrão: o modelo do usuário); não
  modela quanto o effort muda a contagem de tokens. `+x%` indica que o roteado saiu mais caro.
  Estimativa abaixo de US$ 0,0005 aparece como `<$0.001`.
- `— high` (no `nerd`, o último segmento): effort com que rodou a última requisição do loop principal (após o `mainEffort`, se
  ligado); subagentes não o alteram. Oculto até o MOD ver um turno do loop principal.
- `logLevel` não afeta a status line.

Os preços são os de tabela em `src/config.ts` (US$/MTok), incluindo o Fable.

As mensagens do plugin (toasts, respostas do `/jev-orc` e palavras da status line) seguem o idioma do Claude Code e caem para o inglês; a opção `language` (`auto`, `en`, `pt-BR`) força um idioma.

## Log de decisões

`~/.claude/jev-orchestrator/decisions.jsonl`, uma linha JSON por decisão. Campos:

| Campo | Conteúdo |
|---|---|
| `ts` | ISO 8601 |
| `tool_use_id` | id da chamada de Agent |
| `description` | descrição, sem o marcador `[jev]`; `main prompt` nas linhas dos seus próprios prompts (`mainEffort`) |
| `outcome` | `routed`, `fallback`, `skip`, `verifier` ou `main` |
| `models` | modelos (o segundo é o verificador, se houver) |
| `effort`, `profile` | decisão aplicada |
| `reasons` | por que cada escolha foi feita |
| `jev` | números crus do JEV: cada score, o seu `*_confidence` e a chance de cada nível (`*_p0`, `*_p1`, ...), e cada resposta de sim/não |
| `jev_model`, `plugin_version` | a versão do JEV que respondeu (ex.: `jev-1.14.0`) e a versão deste plugin: uma calibração usa uma de cada |
| `error` | `missing_key`, `timeout`, `network`, `bad_payload` ou `http_<status>` |
| `jev_request` | só com `logLevel=debug`: os campos enviados ao JEV, com a tarefa e a última resposta do agente cortadas em 200 caracteres |

Nunca é gravado: a chave de API, o prompt completo, mensagens e resultados de tools.
Rotação: ao passar de 1 MiB, o arquivo vira `decisions.1.jsonl` (uma geração). `logLevel=off`
desliga o log.

```bash
tail -n 20 ~/.claude/jev-orchestrator/decisions.jsonl
tail -n 20 ~/.claude/jev-orchestrator/decisions.jsonl | jq -c 'del(.ts,.tool_use_id)'
```

O log fica fora do repo e não é versionado (`.gitignore`: `decisions*.jsonl`).

## Multi-modelo (opcional)

Desligado por padrão (`multiModel=false`). Ligado, um verificador revisa a resposta quando o JEV
escolheu opus porque o nível de design aberto da complexidade é provável (chance ≥ 0.4), mas não
certo (abaixo de 0.7). O verificador roda no perfil só de leitura `jev-orchestrator:t-read`. Os
cortes ainda não foram calibrados; a recalibração será feita com dados do log (decisão do usuário).

## Effort do prompt principal (opcional)

Desligado por padrão (`mainEffort=false`). O roteamento acima vale só para subagentes; os seus
prompts rodam no modelo da sessão com o seu effort. Ligado (e com `mode=auto`), cada prompt
digitado passa antes pelo JEV e o effort vira o que o JEV escolheu (deliberation), limitado pela
`maxEffort`. Como nos subagentes, é a mediana das chances que o JEV dá a cada nível, não a média. O JEV também lê a última resposta do agente, para julgar uma continuação curta ("sim", "explica melhor") pelo que ela retoma. O modelo nunca muda: trocá-lo no meio da conversa jogaria
fora o cache do prompt. Custa uma chamada ao JEV antes de cada prompt, e até cerca de
24 s de espera quando o JEV não responde (com as novas tentativas). A status line mostra `prompt·<effort>` e o log uma entrada com `"outcome":"main"`; sem o
JEV, o prompt fica com o seu effort. Um turno que começa com mensagem de outro agente, sessão, canal ou colega de equipe, ou com aviso de tarefa em segundo plano (`<agent-message`, `<cross-session-message`, `<channel`, `<teammate-message`, `<task-notification`), não foi digitado por ninguém: o JEV não é consultado, o turno mantém o seu effort e o log não ganha linha.

## Privacidade

A cada spawn de subagente roteado (e a cada prompt, com `mainEffort` ligado) o texto da tarefa é
enviado ao endpoint do JEV (`jevEndpoint`: TypeSafe ou OpenRouter); acima de 4000 caracteres, vão
o começo e o fim, sem o meio. O nome do agente e uma descrição curta dele (o seu `agentHints`, ou a
que o Claude Code dá ao agente, cortada em 120 caracteres) vão junto com a tarefa de um subagente.
Com `mainEffort` ligado, a última resposta do agente vai junto com o seu prompt, cortada do mesmo
jeito em 1500 caracteres. Nada mais sai da sua máquina. A chave fica no armazenamento seguro do
sistema. O log local de decisões guarda esses textos só com `logLevel=debug` (cortados em 200
caracteres); `logLevel=off` não escreve nada.

## Contribuindo

Qualquer melhoria é bem-vinda: correção de bug, doc mais clara, uma pergunta melhor para o JEV, uma ideia nova. Não precisa pedir permissão antes.

1. Abra uma [issue](https://github.com/hiyoku/jev-orc/issues) para conversar, ou vá direto para um pull request.
2. Faça um fork, crie uma branch a partir da `main` e faça a sua mudança. PRs pequenos e focados são mais fáceis de revisar.
3. Rode `claude plugin test .` e `claude plugin validate .`; os dois devem passar.
4. Abra um pull request para a `main` dizendo o que mudou e por quê. As mensagens de commit seguem o estilo do histórico (`feat(escopo): resumo`).
5. Uma PR mergeada lança a versão do `.claude-plugin/plugin.json`: aumente o `version` lá se quiser uma nova tag e uma release no GitHub. Sem aumento, nada é lançado.

## Mais

- [Configuração](docs/configuration.pt-BR.md)
- [Troubleshooting](docs/troubleshooting.pt-BR.md)
