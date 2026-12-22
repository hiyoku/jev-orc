import { EFFORTS, MODELS, type Config, type Effort, type Model, type Profile } from '../config'
import type { JevAnswers } from '../jev/answers'
import type { ToolGroup } from '../tools/groups'

export type Decision = {
  models: Model[]
  effort: Effort
  toolGroups: ToolGroup[]
  profile: Profile
  reasons: string[]
}

// ponytail: cortes não calibrados; recalibrar com ≥200 linhas de decisions.jsonl (distribuição de complexity_p0 e complexity_p3 por modelo escolhido)
// Chance of the mechanical complexity level (0) from which haiku is enough.
const HAIKU_FROM = 0.6
// Chance of the open-design complexity level (3) from which the task goes to opus.
const OPUS_FROM = 0.4
const WEB_RESEARCH_FLOOR = 0.5
// ponytail: corte não calibrado — opus com a chance do nível 3 abaixo deste valor ainda está em dúvida, e um verificador revisa; recalibrar pela distribuição de complexity_p3 nas decisões opus de decisions.jsonl (≥200 linhas)
const VERIFY_BELOW = 0.7

// ponytail: cortes não calibrados; faltar uma tool custa um agent perdido, sobrar uma custa quase nada → shell/edit mais baixos; recalibrar com o replay (docs/dev/known-limits.md)
const GROUP_THRESHOLDS = { edit: 0.3, shell: 0.3, web: 0.5, docs: 0.5, browser: 0.5 } as const satisfies Record<
  Exclude<ToolGroup, 'read'>,
  number
>

const GROUP_QUESTIONS = [
  ['edits_files', 'edit'],
  ['runs_shell', 'shell'],
  ['web_research', 'web'],
  ['library_docs', 'docs'],
  ['browser', 'browser'],
] as const

// The run skill's roles that must not edit, whatever JEV says: `[jev] NN planner: ...`, `[jev] NN reviewer: ...`.
// Matched without the marker: the hook and the log both hold the description after removing it.
const NO_EDIT_ROLE = /^\d+\s+(planner|reviewer):/i
export const mayEdit = (description: string) => !NO_EDIT_ROLE.test(description)
// The groups a role cannot work without: the implementer edits and verifies, the reviewer reads the diff and runs the tests.
const ALWAYS: Partial<Record<ToolGroup, RegExp>> = { edit: /^\d+\s+implementer:/i, shell: /^\d+\s+(implementer|reviewer):/i }

export function decide(answers: JevAnswers, config: Config, description = ''): Decision {
  const toolGroups = groupsOf(answers, description)
  const writes = toolGroups.includes('edit')
  // A writing task never goes to explore.
  const profile: Profile = writes ? 'general' : 'explore'
  const model = projectModel(desiredTier(answers), config)
  const wanted = desiredEffort(answers)
  const effort = projectEffort(wanted, config.efforts)
  const [mechanical, , , open] = answers.complexity.probabilities
  const reasons = [
    `profile ${profile}: ${writes ? 'writes' : 'read-only'}`,
    `model ${model}: complexity p0 ${mechanical.toFixed(2)}, p3 ${open.toFixed(2)}`,
    `effort ${effort}: median deliberation ${wanted}`,
  ]

  const verifier = verifierFor(model, answers, config)
  if (verifier) reasons.push(`verifier ${verifier}: complexity p3 ${open.toFixed(2)}`)

  return { models: verifier ? [model, verifier] : [model], effort, toolGroups, profile, reasons }
}

function groupsOf(answers: JevAnswers, description: string): ToolGroup[] {
  const groups = GROUP_QUESTIONS.filter(([question, group]) => {
    if (ALWAYS[group]?.test(description)) return true
    return answers[question].noul >= GROUP_THRESHOLDS[group] && (group !== 'edit' || mayEdit(description))
  }).map(([, group]) => group)
  return ['read', ...groups]
}

// By the chance of the open level first, then of the mechanical one: the average score hides a split
// between them.
function desiredTier({ complexity, web_research }: JevAnswers): number {
  const [mechanical, , , open] = complexity.probabilities
  let tier = open >= OPUS_FROM ? 2 : mechanical >= HAIKU_FROM ? 0 : 1
  if (web_research.noul >= WEB_RESEARCH_FLOOR) tier = Math.max(tier, 1)
  return tier
}

// The wanted tier, capped at maxModel.
const projectModel = (tier: number, config: Config): Model => MODELS[Math.min(tier, MODELS.indexOf(config.maxModel))]

// The strongest enabled model other than the primary, only when the open level is likely but unsettled.
function verifierFor(primary: Model, { complexity }: JevAnswers, config: Config): Model | undefined {
  const open = complexity.probabilities[3]
  const justified = config.multiModel && open >= OPUS_FROM && open < VERIFY_BELOW
  if (!justified) return undefined
  return MODELS.slice(0, MODELS.indexOf(config.maxModel) + 1).filter((model) => model !== primary).pop()
}

// The median deliberation level, where the chances add up to half: level 0 is low, level 4 is max.
// The average score can land between two peaks, on a level JEV finds unlikely.
export function desiredEffort({ deliberation: { probabilities } }: JevAnswers): Effort {
  const half = probabilities.reduce((sum, p) => sum + p, 0) / 2
  let sum = 0
  return EFFORTS[probabilities.findIndex((p) => (sum += p) >= half)]
}

// Highest allowed effort not above the request; if the request is below all, the lowest allowed.
export function projectEffort(wanted: Effort, allowed: Effort[]): Effort {
  const rank = (effort: Effort) => EFFORTS.indexOf(effort)
  const sorted = [...allowed].sort((a, b) => rank(a) - rank(b))
  return sorted.filter((effort) => rank(effort) <= rank(wanted)).pop() ?? sorted[0]
}
