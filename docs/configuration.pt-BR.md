# Configuração

🌐 [English](configuration.md) · Português (Brasil)

Fonte única: `userConfig` em `.claude-plugin/plugin.json`. Em caso de divergência, vale o código
(`src/config.ts`). Valores inválidos voltam ao default e geram aviso.

Ajuste por `/config` (linha `jev-orchestrator.<campo>`) ou `pluginConfigs["jev-orchestrator"].options` nas settings.

| Campo | Tipo | Padrão | Opções | Descrição |
|---|---|---|---|---|
| `language` | string | `auto` | `auto`, `en`, `pt-BR` | idioma das mensagens do plugin; auto: segue o idioma do Claude Code (ou o locale) e cai para `en` |
| `mode` | string | `auto` | `auto`, `off`, `explicit` | auto: o JEV decide; off: desligado; explicit: só `[jev]`; também muda com `/jev-orc` |
| `agentScope` | string | `builtin` | `builtin`, `all` | quais agentes o roteamento toca. builtin: os do próprio Claude Code (`general-purpose`, `Explore`, `Plan`, `claude`, `claude-code-guide`, `statusline-setup`); all: esses, os seus `.claude/agents` e os agentes de plugins. Só `general-purpose`, `Explore` e `claude` podem trocar o tipo por um perfil de tools; todo outro agente mantém o próprio tipo, prompt e tools e recebe só o modelo e o effort |
| `agentHints` | string | — | pares `nome=texto` separados por `\|` | texto curto que o JEV lê ao lado do nome do agente, ex.: `go-code-reviewer=revisa código Go\|Plan=planeja, nunca edita`; sem dica, o JEV lê a descrição do próprio agente, dada pelo Claude Code. Todo texto é cortado em 120 caracteres |
| `maxModel` | string | `opus` | `haiku`, `sonnet`, `opus` | o modelo mais forte que o JEV pode escolher para um subagente |
| `maxEffort` | string | `xhigh` | `low`..`max` | o maior effort que o JEV pode escolher, para subagentes e (`mainEffort`) os seus prompts |
| `mainEffort` | boolean | `false` | | o JEV define o effort dos seus próprios prompts; o modelo da sessão fica. Envia ao JEV o seu prompt e a última resposta do agente |
| `multiModel` | boolean | `false` | | um segundo modelo, mais forte, revisa tarefas difíceis em que o JEV está inseguro (verificador) |
| `maxAgents` | number | `0` | número inteiro, 0 ou mais | quantos agentes roteados podem rodar ao mesmo tempo; `0`: sem limite. Acima dele, o disparo é recusado e o Claude recebe o aviso de esperar um terminar. Só contam os agentes que o plugin roteia (veja `mode` e `agentScope`), e um disparo feito por um subagente conta, mas nunca é recusado |
| `compareModel` | string | `auto` | `auto`, `haiku`, `sonnet`, `opus`, `fable` | modelo contra o qual a status line precifica os tokens roteados; auto: o modelo da sua sessão. Muda só a status line, não o roteamento |
| `statusStyle` | string | `nerd` | `nerd`, `plain` | só no terminal. nerd: ícones Nerd Font e separadores `│` (exige uma Nerd Font no terminal); plain: só texto, o formato anterior |
| `showStatus` | boolean | `true` | | desenha o status do JEV: a status line no terminal, uma faixa acima do campo de mensagem fora dele; off: nenhum dos dois, o modo e a economia ficam no estado do plugin (chaves `mode`, `total`, `key`, `effort` de `$.state`) para outro plugin desenhar |
| `typesafeApiKey` | string (sensível) | — | | chave do JEV (TypeSafe, ou OpenRouter com o endpoint do OpenRouter), guardada no Keychain e definida em `/plugin` → Installed → jev-orchestrator → Configure options; precedência: `typesafeApiKey` → `TYPESAFE_API_KEY` → `JEV_API_KEY`; vazia ou só espaços conta como ausente |
| `jevEndpoint` | string | `https://api.typesafe.ai/v1/systemone` | URL https | API System One; para o OpenRouter, `https://openrouter.ai/api/v1/systemone` com uma chave do OpenRouter em `typesafeApiKey`; o que não for https volta ao padrão |
| `logLevel` | string | `info` | `off`, `info`, `debug` | nível do log de decisões |

## Valores fixos

Deixaram de ser opções; se um dia precisar, mude em `src/config.ts`.

| Valor | Fixo em |
|---|---|
| Timeout do JEV | 5000 ms por tentativa |
| Novas tentativas do JEV | 3, após timeout, falha de rede ou HTTP 408, 429 e 5xx; pausas de 0,5, 1 e 2 s, ou o que o `Retry-After` pedir, até 8 s no total. Depois, o fallback, após cerca de 24 s no pior caso |
| Fallback quando o JEV falha | `sonnet` · `medium` · todos os grupos de tools, limitado por `maxModel`/`maxEffort` |
| Preços (US$/MTok, input/output/cache read/cache write) | haiku 0.1/0.5/0.01/0.125 (5x numa requisição com mais de 100 mil tokens de prompt, cache incluído) · sonnet 2/10/0.1/2.5 · opus 4/20/0.2/5 · fable 8/40/0.2/10 |

## Como os máximos se aplicam

- Um nível de modelo do JEV acima de `maxModel` cai para `maxModel`; um nível abaixo é mantido.
- Um effort do JEV acima de `maxEffort` cai para `maxEffort`, qualquer que seja o modelo.
- Com `multiModel`, o verificador é o modelo mais forte até `maxModel` que não seja o principal.
