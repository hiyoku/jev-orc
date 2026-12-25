import { update, type AgentSpawnResult, type EngineInterface, type On } from 'claude-code'
import { fallbackProfileFor, PROFILE_MATCHER, profileFor } from '../agents/profiles'
import { hintFor, intercepts, swapsProfile, type Offered } from '../agents/scope'
import { EFFORTS, PRICES, type Config, type Effort, type LogLevel, type Model } from '../config'
import { decide, desiredEffort, projectEffort } from '../domain/policy'
import type { JevAnswers } from '../jev/answers'
import { askJev, JevError, type JevErrorKind } from '../jev/client'
import { agentState, mainState, type JevState } from '../jev/state'
import { jevNumbers, logDecision, type LogEntry, type LogIo } from '../log'
import { addAgent, EMPTY_SAVINGS, formatStatus, TOTAL_KEY, isLongPrompt, type Usage } from '../savings'
import { HISTORY_KEY, recordSession, type HistoryEntry } from '../history'
import { ready, type Session } from '../session'
import type { Savings } from '../../types/index'

const MARKER = /^\[jev\]\s*/
const DEFAULT_TYPE = 'general-purpose'
const ROUTED_IDS_CAP = 1000
// Read by the model, as the error of the refused Agent call.
const limitMessage = (max: number) =>
  `jev-orchestrator: ${max} agents are already running, the limit the user set (maxAgents). The task did not fail and nothing was started: wait for one of them to finish, then make this same Agent call again.`
const VERIFY_PROFILE = 'jev-orchestrator:t-read'
const VERIFY_INSTRUCTION =
  'Review the answer above against the task. Point out errors, gaps and risks, citing file:line. Do not edit anything.'

// Literal, as $.state needs: the savings of this session, kept by the host across a module reload.
const SAVINGS = { plugin: 'jev-orchestrator', key: 'savings' } as const
// The same total in $.state, where other plugins can read it.
const TOTAL = { plugin: 'jev-orchestrator', key: 'total' } as const

// user: what the main loop's last request asked for (the counterfactual); prompt: what it ran with.
type Efforts = { user: string; prompt: string }

// One queue per module for the read-then-write of $.store: agents finishing together both count.
let storeQueue: Promise<unknown> = Promise.resolve()

// The same change folds into the session's savings and into the total across sessions.
// The status never reaches the routing: a failed state write leaves the old line.
async function track($: EngineInterface, config: Config, efforts: Efforts, change: (savings: Savings) => Savings) {
  try {
    const savings = await update($, SAVINGS, (value) => change(value ?? EMPTY_SAVINGS))
    // ponytail: two sessions writing at once can still drop one from the total or the history; a per-session key read on demand if that matters
    // ponytail: one agent under an unknown parent model nulls the total's estimate for good (addAgent); keep a compared-cost sum if that shows up
    let total: Savings | undefined
    const write = storeQueue.then(async () => {
      total = change(((await $.store.get(TOTAL_KEY)) as Savings | undefined) ?? EMPTY_SAVINGS)
      await $.store.set(TOTAL_KEY, total)
      await $.state.set(TOTAL, total)
      // A route alone is no saving yet: only a completed agent enters the history.
      // It adds to the held entry: a resumed session keeps its id, but its $.state starts from zero.
      const added = change(EMPTY_SAVINGS)
      if (added.agents > 0 || added.tokens > 0) {
        const id = await $.session.id()
        const now = await $.clock.now()
        const history = ((await $.store.get(HISTORY_KEY)) as HistoryEntry[] | undefined) ?? []
        const held = history.find((entry) => entry.session === id)
        await $.store.set(HISTORY_KEY, recordSession(history, id, now, change({ ...EMPTY_SAVINGS, ...held })))
      }
    })
    storeQueue = write.catch(() => {})
    try {
      await write
    } catch {} // no store: the session's line alone
    if (config.showStatus) $.ui.status(formatStatus(savings, config.mode, { userEffort: efforts.user, total, promptEffort: efforts.prompt, style: config.statusStyle, compare: config.compareModel }))
  } catch {}
}

type JevIo = Parameters<typeof askJev>[0]
type HttpInit = Parameters<JevIo['http']['fetch']>[1]

// The host follows $ only within this file, so askJev gets literal calls, not $ itself.
const jevIo = ($: EngineInterface) =>
  ({
    env: { get: (name: string) => (name === 'JEV_API_KEY' ? $.env.get('JEV_API_KEY') : $.env.get('TYPESAFE_API_KEY')) },
    http: { fetch: (url: string, init?: HttpInit) => $.http.fetch(url, init) },
    clock: { now: () => $.clock.now(), sleep: (ms: number, options?: { signal?: AbortSignal }) => $.clock.sleep(ms, options) },
  }) as JevIo

// The host follows $ only within this file, so the log gets literal calls, not $ itself.
// A failure toasts once per session (`warned`) and never reaches the routing.
function logTo($: EngineInterface, { text, version }: Session, level: LogLevel, warned: { log: boolean }, entry: LogEntry, request?: JevState) {
  const io: LogIo = {
    home: () => $.env.get('HOME'),
    exists: (path) => $.fs.exists(path),
    read: (path) => $.fs.read(path),
    write: (path, text) => $.fs.write(path, text),
  }
  logDecision(io, level, { ...entry, plugin_version: version }, request, () => {
    if (warned.log) return
    warned.log = true
    $.ui.toast(text.s.toastLog)
  })
}

// A spawn this plugin caused, or one already on a profile of it, is never routed again.
export const isOwnSpawn = (originPlugin: string, self: string, type: string) =>
  originPlugin === self || PROFILE_MATCHER.test(type)

type Routed = { model: Model; verifier?: Model; effort: Effort; profile: string; reasons: string[] }
type Verification = { tool_use_id: string; prompt: string; verifier: Model; description: string }

// tool.call (Agent) decides and passes the call on unchanged; agent.spawn, correlated by tool_use_id,
// applies model, tool profile and shown description; turn.step applies the effort, by agentId.
// Fail-open: a failure never denies; only the user's maxAgents does.
// `session` holds the routed profiles and the language, filled by `ready` once per load: the hooks that read them await it first.
export function routeAgentSpawns(on: On, config: Config, session: Session) {
  const { registered, text } = session
  // What agent.offer said of each type (source and listing line). The host offers agents to the model before it can name one in an Agent call.
  const offered = new Map<string, Offered>()
  const decisions = new Map<string, Routed>()
  // Profiles with an Agent call in flight. agent.offer also gates a rewritten subagentType, so a
  // profile is offered only during its own call and stays hidden from the model's listing.
  // ponytail: a listing built during that window shows the profile; a per-dispatch flag if the host adds one
  const dispatching = new Map<string, number>()
  // Effort of each routed agent, by agentId. Kept past turn.complete: a woken agent keeps its id.
  // shortcut: held per load, so a reload drops it for running agents; keep it in $.state if that shows up
  const agentEfforts = new Map<string, Effort>()
  // Routed spawns in flight. A first turn.step can run before the spawn returns the id, so turn.start
  // claims one by prompt, never waiting (a wait would deadlock).
  // shortcut: two in flight with one prompt can cross efforts until both return; match by id if the host gives one
  const spawning = new Set<{ prompt: string; effort: Effort; agentId?: string }>()
  const effortOf = (id: string) => agentEfforts.get(id) ?? [...spawning].find((s) => s.agentId === id)?.effort
  let warnedMissingKey = false
  const warned = { log: false }
  // Oldest-first eviction past the cap: a repeat older than that is routed again.
  const routedIds = new Set<string>()
  // Agents running, by agentId, freed at their turn.complete. With `reserved`, what maxAgents counts.
  const active = new Set<string>()
  // Slots taken by Agent calls in flight, by tool_use_id: moved to `active` at agent.spawn,
  // released when the call ends without one.
  const reserved = new Set<string>()
  // Primaries whose decision named a verifier, by agentId, until their turn.complete.
  const pendingVerify = new Map<string, Verification>()
  // Routed agents (and verifiers), by agentId: each turn's usage is added, the agent counted once.
  const costed = new Map<string, { routed: Model; parentModel?: string; isVerifier?: boolean; isCounted?: boolean }>()
  // Long-prompt requests, by agentId, until the turn completes.
  const longRequests = new Map<string, Usage[]>()
  // The main loop's last request: the effort it asked for and the one it ran with; unknown until one is seen.
  const efforts: Efforts = { user: '?', prompt: '?' }
  // mainEffort: JEV's effort for each main-loop turn, by turnId, until the turn completes.
  const mainEfforts = new Map<string, Effort>()
  // The main loop's last answer, so JEV sees what a short follow-up ("yes", "explain more") refers to.
  // undefined after a load: read from the transcript at the first prompt. '' when there is none.
  let lastAnswer: string | undefined
  const isFull = () => config.maxAgents > 0 && active.size + reserved.size >= config.maxAgents

  const markRouted = (id: string) => {
    routedIds.add(id)
    if (routedIds.size > ROUTED_IDS_CAP) routedIds.delete(routedIds.values().next().value!)
  }

  // mainEffort: one JEV call per typed prompt; the turn waits for it, retries included.
  // A subagent's turn starts here too: it only claims its spawn in flight.
  on('turn.start', async ($, e, next) => {
    await ready($, session)
    if (e.agentId !== undefined) {
      const claim = [...spawning].find((s) => s.agentId === undefined && s.prompt === e.text)
      if (claim && !agentEfforts.has(e.agentId)) claim.agentId = e.agentId
      return next(e)
    }
    if (!config.mainEffort || config.mode !== 'auto' || !e.text.trim()) return next(e)
    if (lastAnswer === undefined) {
      try {
        lastAnswer = [...(await $.session.messages())].reverse().find((m) => m.role === 'assistant' && m.text.trim())?.text ?? ''
      } catch {
        lastAnswer = '' // no transcript: the prompt goes without it
      }
    }
    const task = mainState(e.text, lastAnswer)
    const entry = { tool_use_id: e.turnId, description: e.text.slice(0, 80), models: [] }
    try {
      const { answers, model } = await askJev(jevIo($), task, config, next.signal)
      const effort = desiredEffort(answers)
      mainEfforts.set(e.turnId, effort)
      const reasons = [`effort ${effort}: median deliberation ${effort}`]
      logTo($, session, config.logLevel, warned, { ...entry, outcome: 'main', effort, reasons, jev: jevNumbers(answers), jev_model: model }, task)
      await track($, config, efforts, (savings) => ({ ...savings, route: `${text.s.mainRoute}·${effort}`, jevCalls: savings.jevCalls + 1 }))
    } catch (err) {
      // The prompt keeps the user's effort; a missing key toasts once, as for the agents.
      const kind = err instanceof JevError ? err.kind : undefined
      if (kind === 'missing_key' && !warnedMissingKey) {
        warnedMissingKey = true
        $.ui.toast(text.s.toastMissingKey)
      }
      logTo($, session, config.logLevel, warned, { ...entry, outcome: 'skip', reasons: [String(kind ?? err)], error: kind }, task)
    }
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    const wanted = e.agentId === undefined ? mainEfforts.get(e.turnId) : effortOf(e.agentId)
    // A model without effort keeps none; maxEffort bounds JEV's pick and, unless mode=off, the user's own effort.
    const main = e.agentId === undefined && config.mode !== 'off'
    const target = wanted ?? (main && (EFFORTS as readonly string[]).includes(String(e.effort)) ? (e.effort as Effort) : undefined)
    const effort = target === undefined || e.effort === undefined ? e.effort : projectEffort(target, config.efforts)
    if (e.agentId === undefined && e.effort !== undefined) {
      efforts.user = String(e.effort)
      // The line is redrawn only when the shown effort changes, not on every step.
      if (String(effort) !== efforts.prompt) {
        efforts.prompt = String(effort)
        await track($, config, efforts, (savings) => savings)
      }
    }
    const result = yield* next(effort === e.effort ? e : { ...e, effort })
    // Not held in `costed`: a first step can run before the spawn returns.
    if (e.agentId !== undefined && result.usage && isLongPrompt(result.usage)) longRequests.set(e.agentId, [...(longRequests.get(e.agentId) ?? []), result.usage])
    return result
  })

  on('agent.offer', { agent: PROFILE_MATCHER }, (_$, e) => ({ isOffered: (dispatching.get(e.agent) ?? 0) > 0 }))

  // Observes only: the offer goes on unchanged.
  on('agent.offer', (_$, e, next) => {
    offered.set(e.agent, { source: e.source, description: e.description })
    return next(e)
  })

  const fallback = (reason: string, description: string): Routed => ({
    model: config.fallback.model,
    effort: config.fallback.effort,
    profile: fallbackProfileFor(description),
    reasons: [reason],
  })

  on('tool.call', { tool: 'Agent' }, async ($, e, next) => {
    await ready($, session)
    const type = e.subagent_type ?? DEFAULT_TYPE
    const marked = MARKER.test(e.description)
    const untouched =
      config.mode === 'off' ||
      (config.mode === 'explicit' && !marked) ||
      type === 'fork' ||
      // ponytail: the tool marks it deprecated and ignored; a teammate shows only at agent.spawn (isTeammate); revisit if the Agent tool exposes a non-deprecated teammate flag
      e.team_name !== undefined ||
      !intercepts(config.agentScope, type, offered.get(type)) ||
      isOwnSpawn(next.origin.plugin, $.plugin.name, type) ||
      routedIds.has(e.tool_use_id)
    if (untouched) return next(e)
    const description = e.description.replace(MARKER, '')
    // A subagent's own spawn is never refused: it would wait for a slot that it may be holding itself.
    if (e.agentId === undefined && isFull()) {
      logTo($, session, config.logLevel, warned, { tool_use_id: e.tool_use_id, description, outcome: 'skip', models: [], reasons: ['maxAgents'] })
      return { deny: limitMessage(config.maxAgents) }
    }
    markRouted(e.tool_use_id)
    reserved.add(e.tool_use_id)

    let routed: Routed
    let answers: JevAnswers | undefined
    let jevModel: string | undefined
    let asked: JevState | undefined
    let error: JevErrorKind | undefined
    let fellBack = false
    try {
      const task = agentState(e.prompt, type, hintFor(type, offered.get(type), config.agentHints), description)
      asked = task
      ;({ answers, model: jevModel } = await askJev(jevIo($), task, config, next.signal))
      const decision = decide(answers, config, description)
      routed = { model: decision.models[0], verifier: decision.models[1], effort: decision.effort, profile: profileFor(decision), reasons: decision.reasons }
    } catch (err) {
      if (err instanceof JevError && err.kind === 'missing_key' && !warnedMissingKey) {
        warnedMissingKey = true
        $.ui.toast(text.s.toastMissingKey)
      }
      if (err instanceof JevError) error = err.kind
      fellBack = true
      routed = fallback(error ?? (err instanceof Error ? err.message : String(err)), description)
    }

    const models =routed.verifier ? [routed.model, routed.verifier] : [routed.model]
    const jev = answers && jevNumbers(answers)
    logTo($, session, config.logLevel, warned, { tool_use_id: e.tool_use_id, description, outcome: fellBack ? 'fallback' : 'routed', models, effort: routed.effort, profile: routed.profile, reasons: routed.reasons, jev, jev_model: jevModel, error }, asked)
    const route = fellBack ? `${text.s.fallback} (${routed.reasons[0]})` : `${routed.model}·${routed.effort}·${routed.profile.replace(PROFILE_MATCHER, '')}`
    await track($, config, efforts, (savings) => ({ ...savings, route, jevCalls: savings.jevCalls + (answers ? 1 : 0) }))

    // The engine raises agent.spawn inside this next(); the entry lives only for that call.
    decisions.set(e.tool_use_id, routed)
    const { profile } = routed
    dispatching.set(profile, (dispatching.get(profile) ?? 0) + 1)
    try {
      // As the model made it: auto mode refuses a call changed after its review.
      return await next(e)
    } finally {
      dispatching.set(profile, dispatching.get(profile)! - 1)
      decisions.delete(e.tool_use_id)
      reserved.delete(e.tool_use_id)
    }
  })

  on('agent.spawn', async ($, e, next) => {
    const routed = decisions.get(e.tool_use_id)
    decisions.delete(e.tool_use_id)
    if (!routed) return next(e)
    // description is what the task shows as: the marker comes off here, not in the reviewed call.
    const call = { ...e, description: e.description.replace(MARKER, '') }
    if (isOwnSpawn(next.origin.plugin, $.plugin.name, e.subagentType) || e.fork || e.isTeammate || e.workflow) return next(call)

    let spawned: AgentSpawnResult | undefined
    const flight = { prompt: e.prompt, effort: routed.effort }
    spawning.add(flight)
    try {
      // Only a generic agent trades its type for a tool profile; any other keeps its own prompt and tools and gets the model alone.
      if (swapsProfile(e.subagentType, offered.get(e.subagentType)) && registered.has(routed.profile)) {
        try {
          spawned = await next({ ...call, model: routed.model, subagentType: routed.profile })
        } catch {
          // a hook beneath refused the profile: keep the model only
        }
      }
      if (spawned === undefined || spawned.deny !== undefined) spawned = await next({ ...call, model: routed.model })
    } finally {
      spawning.delete(flight)
    }
    reserved.delete(e.tool_use_id)
    if (spawned.agentId !== undefined) {
      agentEfforts.set(spawned.agentId, routed.effort)
      if (agentEfforts.size > ROUTED_IDS_CAP) agentEfforts.delete(agentEfforts.keys().next().value!)
      active.add(spawned.agentId)
      costed.set(spawned.agentId, { routed: routed.model, parentModel: e.parentModel })
      if (routed.verifier) pendingVerify.set(spawned.agentId, { tool_use_id: e.tool_use_id, prompt: e.prompt, verifier: routed.verifier, description: call.description })
    }
    return spawned
  })

  // A /clear or a resume starts another conversation: its first prompt follows no answer, and an
  // agent of the old one that never reported its end must not hold a slot.
  on('session.end', (_$, e, next) => {
    lastAnswer = ''
    active.clear()
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined) {
      if (e.answer.trim()) lastAnswer = e.answer
      mainEfforts.delete(e.turnId)
      return next(e)
    }
    // ponytail: a woken agent runs without a maxAgents slot, freed at its first turn.complete; revisit if the host exposes an agent-ended event
    active.delete(e.agentId)
    const cost = costed.get(e.agentId)
    const usage = e.usage
    const long = longRequests.get(e.agentId)
    longRequests.delete(e.agentId)
    if (cost && usage) {
      // Read before track: the change runs more than once.
      const { isCounted } = cost
      cost.isCounted = true
      await track($, config, efforts, (savings) => addAgent(savings, usage, cost.routed, cost.parentModel, PRICES, config.compareModel, cost.isVerifier, long, isCounted))
    }
    const pending = pendingVerify.get(e.agentId)
    pendingVerify.delete(e.agentId)
    if (!pending || e.reason !== 'answer') return next(e)

    // Started unawaited: the primary's answer never waits on its verifier. Its spawn carries this
    // plugin's origin, so both routing hooks pass it through (isOwnSpawn).
    const verify = async ({ tool_use_id, prompt, verifier, description }: Verification, answer: string) => {
      if (!registered.has(VERIFY_PROFILE)) return $.ui.toast(text.s.toastVerifierProfile(VERIFY_PROFILE))
      if (isFull()) return $.ui.toast(text.s.toastVerifierMax)
      const slot = `verify:${tool_use_id}`
      reserved.add(slot)
      dispatching.set(VERIFY_PROFILE, (dispatching.get(VERIFY_PROFILE) ?? 0) + 1)
      try {
        const spawned = await $.agent.spawn({
          prompt: `${prompt}\n\n--- Answer to review ---\n${answer}\n\n--- Your task ---\n${VERIFY_INSTRUCTION}`,
          model: verifier,
          subagentType: VERIFY_PROFILE,
          description: `verify: ${description}`,
        })
        if (spawned.deny !== undefined) return $.ui.toast(text.s.toastVerifierDenied(spawned.deny))
        if (spawned.agentId !== undefined) {
          active.add(spawned.agentId)
          costed.set(spawned.agentId, { routed: verifier, isVerifier: true })
        }
        logTo($, session, config.logLevel, warned, { tool_use_id, description, outcome: 'verifier', models: [verifier], profile: VERIFY_PROFILE, reasons: [] })
      } finally {
        reserved.delete(slot)
        dispatching.set(VERIFY_PROFILE, dispatching.get(VERIFY_PROFILE)! - 1)
      }
    }
    verify(pending, e.answer).catch((err) => $.ui.toast(text.s.toastVerifierFailed(err instanceof Error ? err.message : String(err))))
    return next(e)
  })
}
