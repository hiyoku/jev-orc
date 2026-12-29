import type { AgentSpawnInput, On } from 'claude-code'
import { expect, mock, test as baseTest, type Engine } from 'claude-code/testing'
import { FALLBACK_PROFILE } from '../agents/profiles'
import { LOG_PATH } from '../log'
import { STRINGS } from '../i18n'
import { TOTAL_KEY } from '../savings'
import { HISTORY_KEY, type HistoryEntry } from '../history'
import { isOwnSpawn } from './spawn'
import { MAX_TASK_CHARS, type JevState } from '../jev/state'

// Plain status line for the expected strings; a test's own options win.
const test: typeof baseTest = ((name: string, a: any, b?: any) =>
  typeof a === 'function'
    ? baseTest(name, { options: { statusStyle: 'plain' } }, a)
    : baseTest(name, { ...a, options: { statusStyle: 'plain', ...a.options } }, b)) as never

const KEY = 'sk-test'
const HOME = '/home/u'
const START = { cwd: '/work', surface: null, isInteractive: false }
// Read-only, low complexity, low deliberation: haiku + low + t-read.
const READ_ONLY = {
  complexity: { score: 0.2, confidence: 0.9, probabilities: [0.8, 0.2, 0, 0] },
  deliberation: { score: 0, confidence: 1, probabilities: [1, 0, 0, 0, 0] },
  edits_files: { noul: 0 }, runs_shell: { noul: 0 }, web_research: { noul: 0 },
  library_docs: { noul: 0 }, browser: { noul: 0 },
}
// Writes, medium complexity: sonnet + t-read-edit.
const WRITES = { ...READ_ONLY, complexity: { score: 1.5, confidence: 0.9, probabilities: [0, 0.5, 0.5, 0] }, edits_files: { noul: 0.9 } }

type Agent = {
  tool_use_id: string; description: string; prompt: string; subagent_type?: string; name?: string; team_name?: string
  model?: string; effort?: string
}
type JevBody = { state: JevState }
type World = {
  env?: Record<string, string>
  jev?: (body: JevBody) => Promise<unknown> | unknown
  isSilent?: boolean
  unregistered?: string
  // false: the plugin loads without session.start, as after a reload (an option change)
  start?: boolean
  // the spawn does not return until this resolves
  hold?: Promise<void>
  slowStore?: boolean
  kitState?: boolean // the test kit holds $.state, so writes redraw a mounted band
}

const spawnInput = (a: Agent, extra: Partial<AgentSpawnInput> = {}): AgentSpawnInput => ({
  tool_use_id: a.tool_use_id, prompt: a.prompt, description: a.description,
  subagentType: a.subagent_type ?? 'general-purpose', model: a.model, provider: { plugin: 'engine', tier: 'core' },
  parentModel: 'claude-haiku-5-5', background: true, fork: a.subagent_type === 'fork', ...extra,
})

// The Agent tool raises agent.spawn and, as core does, refuses a type agent.offer hides.
async function world($: Engine, on: On, opts: World = {}) {
  const tools: Agent[] = []
  const spawns: AgentSpawnInput[] = []
  const toasts: string[] = []
  const bodies: JevBody[] = []
  const auths: (string | undefined)[] = []
  const registers: string[] = []
  const files = new Map<string, string>()
  const statuses: (string | undefined)[] = []
  // $.state held by the host: it outlives the plugin's module, as across a reload.
  const state = new Map<string, { value: unknown; version: number }>()
  const store = new Map<string, unknown>()
  mock.env(on, { HOME, ...(opts.env ?? { TYPESAFE_API_KEY: KEY }) })
  const clock = mock.clock(on)
  on('session.start', (_, e) => e)
  on('agent.register', (_, spec) => {
    registers.push(spec.name)
    if (spec.name === opts.unregistered) throw new Error('refused')
    return { value: { agent: `jev-orchestrator:${spec.name}` } }
  })
  on('agent.offer', () => ({ isOffered: true }))
  on('ui.toast', (_, e) => (toasts.push(e.text), { value: undefined }))
  on('ui.status', (_, e) => (statuses.push(e.text), { value: undefined }))
  if (!opts.kitState) {
    on('state.get', (_, e) => ({ value: state.get(e.key) ?? { value: undefined, version: 0 } }))
    on('state.set', (_, e) => {
      const held = state.get(e.key) ?? { value: undefined, version: 0 }
      if (e.ifVersion !== undefined && e.ifVersion !== held.version) return { value: { isSet: false, version: held.version } }
      state.set(e.key, { value: e.value, version: held.version + 1 })
      return { value: { isSet: true, version: held.version + 1 } }
    })
  }
  on('store.get', async (_, e) => {
    const value = store.get(e.key)
    if (opts.slowStore) await tick()
    return { value }
  })
  on('store.set', (_, e) => (store.set(e.key, e.value), { value: undefined }))
  on('session.id', () => ({ value: 'session-1' }))
  on('fs.exists', (_, e) => ({ value: files.has(e.path) }))
  // The plugin's manifest, wherever the host puts the plugin's root.
  on('fs.read', (_, e) => ({ value: e.path.endsWith('/.claude-plugin/plugin.json') ? '{"version":"9.9.9"}' : files.get(e.path)! }))
  on('fs.write', (_, e) => (files.set(e.path, e.text), { value: undefined }))
  on('http.fetch', async (_, e) => {
    const body = JSON.parse(e.init?.body ?? '{}') as JevBody
    bodies.push(body)
    auths.push(e.init?.headers?.Authorization)
    if (opts.isSilent) {
      // As the host does: the request is cancelled at its own timeout.
      await clock.sleep(e.init!.timeoutMs!)
      throw new Error('cancelled')
    }
    const answers = await (opts.jev ?? (() => READ_ONLY))(body)
    return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify({ model: 'jev-test', answers }) } }
  })
  on('tool.call', async (_, e) => {
    const a = e as unknown as Agent
    tools.push(a)
    return { result: (await $.agent.spawn(spawnInput(a))) as never }
  })
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('agent.spawn', async (_, e) => {
    const offered = await $.agent.offer({ agent: e.subagentType, description: '', source: e.provider.plugin === 'engine' ? 'built-in' : 'plugin', provider: e.provider })
    if (!offered.isOffered) throw new Error(`names no agent this call can dispatch: ${e.subagentType}`)
    spawns.push(e)
    await opts.hold
    return { model: e.model ?? 'inherit', agentId: `a-${e.tool_use_id}` }
  })
  if (opts.start !== false) await $.session.start(START)
  const logLines = () => (files.get(`${HOME}/${LOG_PATH}`) ?? '').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  return { tools, spawns, toasts, bodies, auths, registers, clock, files, statuses, logLines, state, store }
}

const agent = (id: string, extra: Partial<Agent> = {}): Agent => ({
  tool_use_id: id, description: 'read file', prompt: 'read README', subagent_type: 'general-purpose', ...extra,
})

// Past the four attempts and the three pauses between them.
const outlast = async (clock: { advance: (ms: number) => Promise<void> }) => {
  for (let i = 0; i < 7; i++) await clock.advance(5000)
}

const callAgent = ($: Engine, a: Agent) => $.tool.call({ tool: 'Agent', ...a } as never)

test('happy path: model and profile at spawn, effort at turn.step, by tool_use_id', async ($, on) => {
  const s = stepper(on)
  const w = await world($, on)
  await callAgent($, agent('t1', { prompt: 'x'.repeat(MAX_TASK_CHARS + 50) }))
  expect(await s.effortOf($, 't1')).toBe('low')
  expect(w.bodies[0].state.tarefa).toHaveLength(MAX_TASK_CHARS)
  expect(w.bodies[0].state).toMatchObject({ tarefa_cortada: true, agente: { tipo: 'general-purpose' }, descricao: 'read file' })
  expect(w.spawns[0].tool_use_id).toBe('t1')
  expect(w.spawns[0].model).toBe('haiku')
  expect(w.spawns[0].subagentType).toBe('jev-orchestrator:t-read')
})

test('profiles stay hidden from the model outside their own call', async ($, on) => {
  await world($, on)
  await callAgent($, agent('t1'))
  const provider = { plugin: 'jev-orchestrator', tier: 'user' } as const
  expect(await $.agent.offer({ agent: 'jev-orchestrator:t-read', description: '', source: 'plugin', provider })).toEqual({ isOffered: false })
})

test('spawn without a decision is untouched', async ($, on) => {
  const w = await world($, on)
  await $.agent.spawn(spawnInput(agent('none')))
  expect(w.spawns[0].model).toBeUndefined()
  expect(w.spawns[0].subagentType).toBe('general-purpose')
})

test('JEV timeout falls back, with fallbackEffort', async ($, on) => {
  const s = stepper(on)
  const w = await world($, on, { isSilent: true })
  const call = callAgent($, agent('slow'))
  await outlast(w.clock)
  await call
  expect(await s.effortOf($, 'slow')).toBe('medium')
  expect(w.spawns[0].model).toBe('sonnet')
  expect(w.spawns[0].subagentType).toBe(FALLBACK_PROFILE)
})

test('a planner or reviewer gets no edit tools, routed or on the fallback', async ($, on) => {
  let isDown = false
  const w = await world($, on, { jev: () => (isDown ? {} : { ...WRITES, runs_shell: { noul: 0.9 } }) })
  await callAgent($, agent('t1', { description: '[jev] 01 planner: slugify' }))
  await callAgent($, agent('t2', { description: '[jev] 01 reviewer: slugify' }))
  await callAgent($, agent('t3', { description: '[jev] 01 implementer: slugify' }))
  isDown = true
  await callAgent($, agent('t4', { description: '[jev] 02 reviewer: slugify' }))
  await callAgent($, agent('t5', { description: '[jev] 02 implementer: slugify' }))
  expect(w.spawns.map((s) => s.subagentType)).toEqual([
    'jev-orchestrator:t-read-shell',
    'jev-orchestrator:t-read-shell',
    'jev-orchestrator:t-read-edit-shell',
    'jev-orchestrator:t-read-shell-web-docs-browser',
    FALLBACK_PROFILE,
  ])
  expect(w.registers).toContain('t-read-shell-web-docs-browser')
})

test('Explore never gets edit tools, whatever JEV or the description says', async ($, on) => {
  let isDown = false
  const w = await world($, on, { jev: () => (isDown ? {} : WRITES) })
  await callAgent($, agent('x1', { subagent_type: 'Explore' }))
  await callAgent($, agent('x2', { subagent_type: 'Explore', description: '[jev] 01 implementer: slugify' }))
  isDown = true
  await callAgent($, agent('x3', { subagent_type: 'Explore' }))
  const profiles = w.spawns.map((s) => s.subagentType)
  expect(profiles).toEqual(['jev-orchestrator:t-read', 'jev-orchestrator:t-read-shell', 'jev-orchestrator:t-read-shell-web-docs-browser'])
  for (const profile of profiles) expect(w.registers).toContain(profile.replace('jev-orchestrator:', ''))
})

test('missing key: fallback and a single toast', async ($, on) => {
  const w = await world($, on, { env: {} })
  await callAgent($, agent('k1'))
  await callAgent($, agent('k2'))
  expect(w.bodies).toHaveLength(0)
  expect(w.toasts).toHaveLength(1)
  expect(w.spawns.map((s) => s.subagentType)).toEqual([FALLBACK_PROFILE, FALLBACK_PROFILE])
  expect(w.toasts[0]).toContain('/plugin → Installed → jev-orchestrator → Configure options')
  expect(w.toasts[0]).toContain('TYPESAFE_API_KEY')
})

const OPTION_KEY = 'fake-option-key-not-real'

test('the key option wins over the environment and never leaks', { options: { typesafeApiKey: OPTION_KEY, logLevel: 'debug' } }, async ($, on) => {
  const w = await world($, on, { env: { TYPESAFE_API_KEY: KEY, JEV_API_KEY: KEY } })
  await callAgent($, agent('o1'))
  expect(w.auths).toEqual([`Bearer ${OPTION_KEY}`])
  expect(w.spawns[0].model).toBe('haiku')
  // Everything the world captured, but the request itself.
  const seen = JSON.stringify({ toasts: w.toasts, statuses: w.statuses, files: [...w.files], spawns: w.spawns, tools: w.tools, state: [...w.state] })
  expect(seen.includes(OPTION_KEY)).toBe(false)
})

test('the key option never leaks on a failed call', { options: { typesafeApiKey: OPTION_KEY, logLevel: 'debug' } }, async ($, on) => {
  const w = await world($, on, { jev: () => { throw new Error(`echo ${OPTION_KEY}`) } })
  const call = callAgent($, agent('o2'))
  await outlast(w.clock)
  await call
  expect(w.spawns[0].subagentType).toBe(FALLBACK_PROFILE)
  const seen = JSON.stringify({ toasts: w.toasts, statuses: w.statuses, files: [...w.files], spawns: w.spawns, tools: w.tools, state: [...w.state] })
  expect(seen.includes(OPTION_KEY)).toBe(false)
})

test('pt-BR: the missing-key toast is Portuguese and the key option still never leaks', { options: { language: 'pt-BR', typesafeApiKey: OPTION_KEY, logLevel: 'debug' } }, async ($, on) => {
  const w = await world($, on, { jev: () => { throw new Error(`echo ${OPTION_KEY}`) } })
  const call = callAgent($, agent('o3'))
  await outlast(w.clock)
  await call
  expect(w.spawns[0].subagentType).toBe(FALLBACK_PROFILE)
  expect(w.statuses.at(-1)).toContain('fallback')
  const seen = JSON.stringify({ toasts: w.toasts, statuses: w.statuses, files: [...w.files], spawns: w.spawns, tools: w.tools, state: [...w.state] })
  expect(seen.includes(OPTION_KEY)).toBe(false)
})

test('pt-BR: missing key toast', { options: { language: 'pt-BR' } }, async ($, on) => {
  const w = await world($, on, { env: {} })
  await callAgent($, agent('k3'))
  expect(w.toasts[0]).toContain('chave ausente')
})

for (const blank of ['', '   ']) {
  test(`a blank key option (${JSON.stringify(blank)}) falls back to the environment`, { options: { typesafeApiKey: blank } }, async ($, on) => {
    const w = await world($, on)
    await callAgent($, agent('b1'))
    expect(w.auths).toEqual([`Bearer ${KEY}`])
  })
}

test('mode=off touches nothing', { options: { mode: 'off' } }, async ($, on) => {
  const s = stepper(on)
  const w = await world($, on)
  await callAgent($, agent('off'))
  expect(await s.effortOf($, 'off')).toBe('high')
  expect(w.bodies).toHaveLength(0)
  expect(w.spawns[0].model).toBeUndefined()
  expect(w.spawns[0].subagentType).toBe('general-purpose')
})

test('explicit: only [jev]-marked calls are routed, and the marker is removed', { options: { mode: 'explicit' } }, async ($, on) => {
  const s = stepper(on)
  const w = await world($, on)
  await callAgent($, agent('plain'))
  await callAgent($, agent('marked', { description: '[jev] read file' }))
  expect(await s.effortOf($, 'plain')).toBe('high')
  expect(w.spawns[0].subagentType).toBe('general-purpose')
  expect(await s.effortOf($, 'marked')).toBe('low')
  expect(w.spawns[1].description).toBe('read file')
  expect(w.spawns[1].subagentType).toBe('jev-orchestrator:t-read')
  expect(w.bodies).toHaveLength(1)
})

test('forks and teammates are untouched', async ($, on) => {
  const s = stepper(on)
  const w = await world($, on)
  await callAgent($, agent('fork', { subagent_type: 'fork' }))
  await callAgent($, agent('mate', { name: 'scout', team_name: 'crew' }))
  expect(await s.effortOf($, 'fork')).toBe('high')
  expect(await s.effortOf($, 'mate')).toBe('high')
  expect(w.bodies).toHaveLength(0)
  expect(w.spawns.map((s) => s.subagentType)).toEqual(['fork', 'general-purpose'])
  expect(w.spawns.map((s) => s.model)).toEqual([undefined, undefined])
})

test('a named subagent that is not a teammate is routed', async ($, on) => {
  const s = stepper(on)
  const w = await world($, on)
  await callAgent($, agent('named', { name: 'scout' }))
  expect(await s.effortOf($, 'named')).toBe('low')
  expect(w.spawns[0].model).toBe('haiku')
  expect(w.spawns[0].subagentType).toBe('jev-orchestrator:t-read')
})

test('a type outside the scope is preserved', async ($, on) => {
  const s = stepper(on)
  const w = await world($, on)
  await callAgent($, agent('go', { subagent_type: 'go-code-reviewer' }))
  expect(await s.effortOf($, 'go')).toBe('high')
  expect(w.spawns[0].subagentType).toBe('go-code-reviewer')
  expect(w.spawns[0].model).toBeUndefined()
})

test('a profile whose registration failed gets the model only', async ($, on) => {
  const s = stepper(on)
  const w = await world($, on, { unregistered: 't-read' })
  await callAgent($, agent('noprof'))
  expect(await s.effortOf($, 'noprof')).toBe('low')
  expect(w.spawns[0].model).toBe('haiku')
  expect(w.spawns[0].subagentType).toBe('general-purpose')
})

test('concurrent spawns with different tool_use_ids do not mix', async ($, on) => {
  const s = stepper(on)
  const w = await world($, on, { jev: (body) => (body.state.tarefa === 'edit' ? WRITES : READ_ONLY) })
  await Promise.all([callAgent($, agent('r')), callAgent($, agent('g', { prompt: 'edit' }))])
  const byId = Object.fromEntries(w.spawns.map((s) => [s.tool_use_id, s]))
  expect(byId.r.model).toBe('haiku')
  expect(byId.r.subagentType).toBe('jev-orchestrator:t-read')
  expect(byId.g.model).toBe('sonnet')
  expect(byId.g.subagentType).toBe('jev-orchestrator:t-read-edit')
  expect(await s.effortOf($, 'g')).toBe('low')
})

// The kit can't fake this plugin's origin, so the shared predicate is tested directly (spike H6).
test('a spawn this plugin caused, or on its own profile, is its own', () => {
  expect(isOwnSpawn('jev-orchestrator', 'jev-orchestrator', 'general-purpose')).toBe(true)
  expect(isOwnSpawn('engine', 'jev-orchestrator', 'jev-orchestrator:t-read')).toBe(true)
  expect(isOwnSpawn('engine', 'jev-orchestrator', 'general-purpose')).toBe(false)
})

test('a jev-orchestrator:* type does not call the JEV', async ($, on) => {
  const s = stepper(on)
  const w = await world($, on)
  // The call itself is refused beneath: agent.offer hides the profile outside a routed call.
  await callAgent($, agent('own', { subagent_type: 'jev-orchestrator:t-read' })).catch(() => {})
  expect(w.bodies).toHaveLength(0)
  expect(await s.effortOf($, 'own')).toBe('high')
})

test('a repeated tool_use_id is routed once', async ($, on) => {
  const w = await world($, on)
  await callAgent($, agent('same'))
  await callAgent($, agent('same'))
  expect(w.bodies).toHaveLength(1)
  expect(w.spawns.map((s) => s.model)).toEqual(['haiku', undefined])
})

const tick = () => new Promise((resolve) => setTimeout(resolve, 1))

test('no limit by default: a burst is routed whole, with the right decisions', async ($, on) => {
  const w = await world($, on, { jev: async (body) => (await tick(), body.state.tarefa === 'edit' ? WRITES : READ_ONLY) })
  const ids = Array.from({ length: 20 }, (_, i) => `p${i}`)
  await Promise.all(ids.map((id, i) => callAgent($, agent(id, { prompt: i % 2 ? 'edit' : 'read' }))))
  expect(w.bodies).toHaveLength(ids.length)
  expect(new Set(w.registers).size).toBe(w.registers.length)
  for (const [i, id] of ids.entries()) {
    const spawn = w.spawns.find((s) => s.tool_use_id === id)!
    expect(spawn.model).toBe(i % 2 ? 'sonnet' : 'haiku')
    expect(spawn.subagentType).toBe(i % 2 ? 'jev-orchestrator:t-read-edit' : 'jev-orchestrator:t-read')
  }
})

test('maxAgents: a burst starts only that many, and an agent that ends, even aborted, frees its slot', { options: { maxAgents: 2 } }, async ($, on) => {
  const w = await world($, on, { jev: async () => (await tick(), READ_ONLY) })
  const results = (await Promise.all(['b0', 'b1', 'b2'].map((id) => callAgent($, agent(id))))) as { deny?: string }[]
  expect(results.map((r) => r.deny !== undefined)).toEqual([false, false, true])
  expect(results[2].deny).toContain('2 agents are already running')
  await settle()
  expect(w.bodies).toHaveLength(2)
  expect(w.spawns).toHaveLength(2)
  expect(w.logLines().find((l) => l.tool_use_id === 'b2')).toMatchObject({ outcome: 'skip', reasons: ['maxAgents'] })
  const done = { answer: '', durationMs: 1, turnId: 't' } as const
  await $.turn.complete({ ...done, isAborted: false, reason: 'answer' }) // the main loop's turn frees nothing
  expect(((await callAgent($, agent('still'))) as { deny?: string }).deny).toBeDefined()
  await $.turn.complete({ ...done, isAborted: true, reason: 'aborted', agentId: 'a-b0' })
  await callAgent($, agent('again'))
  expect(w.spawns.at(-1)!.tool_use_id).toBe('again')
  expect(w.spawns.at(-1)!.subagentType).toBe('jev-orchestrator:t-read')
})

test('maxAgents: a /clear frees the slots of agents that never reported their end', { options: { maxAgents: 1 } }, async ($, on) => {
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))
  const w = await world($, on)
  await callAgent($, agent('old'))
  await $.session.end({ reason: 'clear', sessionId: 's', resume: 's' } as never)
  await callAgent($, agent('new'))
  expect(w.spawns.at(-1)!.tool_use_id).toBe('new')
})

test("maxAgents never refuses a subagent's own spawn: it may hold the slot it would wait for", { options: { maxAgents: 1, agentScope: 'all' } }, async ($, on) => {
  const w = await world($, on)
  await callAgent($, agent('lead', { subagent_type: 'mine:lead' }))
  await $.tool.call({ tool: 'Agent', ...agent('child'), agentId: 'a-lead' } as never)
  expect(w.spawns.at(-1)!.tool_use_id).toBe('child')
})

test('maxAgents leaves the spawns the plugin does not route alone', { options: { maxAgents: 1 } }, async ($, on) => {
  const w = await world($, on)
  await callAgent($, agent('one'))
  await callAgent($, agent('fork', { subagent_type: 'fork' }))
  expect(w.spawns).toHaveLength(2)
})

const settle = async () => { for (let i = 0; i < 20; i++) await tick() }

test('one log line per routed spawn, and the status names the routing', async ($, on) => {
  const w = await world($, on)
  await callAgent($, agent('l1', { description: '[jev] read file' }))
  await settle()
  const lines = w.logLines()
  expect(lines).toHaveLength(1)
  expect(lines[0]).toMatchObject({
    tool_use_id: 'l1', description: 'read file', outcome: 'routed', models: ['haiku'], effort: 'low',
    profile: 'jev-orchestrator:t-read', jev: { complexity: 0.2, complexity_confidence: 0.9, complexity_p0: 0.8, deliberation: 0 },
    jev_model: 'jev-test', plugin_version: '9.9.9',
  })
  expect(w.statuses.at(-1)).toBe('jev ON · haiku·low·t-read')
})

test('fallback logs the error kind and never the key', async ($, on) => {
  const w = await world($, on, { isSilent: true })
  const call = callAgent($, agent('slow'))
  await outlast(w.clock)
  await call
  await settle()
  expect(w.logLines()[0]).toMatchObject({ outcome: 'fallback', error: 'timeout', models: ['sonnet'], effort: 'medium' })
  expect(w.statuses.at(-1)).toBe('jev ON · fallback (timeout)')
  for (const text of w.files.values()) expect(text).not.toContain(KEY)
})

test('the key never reaches the log, even at debug with a bad payload', { options: { logLevel: 'debug' } }, async ($, on) => {
  const w = await world($, on, { jev: () => ({ broken: true }) })
  await callAgent($, agent('bad', { prompt: `use ${KEY}`.padEnd(400, '.') }))
  await settle()
  expect(w.logLines()[0]).toMatchObject({ outcome: 'fallback', error: 'bad_payload' })
  expect(w.logLines()[0].jev_request.tarefa).toHaveLength(200)
  for (const text of w.files.values()) expect(text).not.toContain('Bearer')
})

test('logLevel off writes nothing', { options: { logLevel: 'off' } }, async ($, on) => {
  const w = await world($, on)
  await callAgent($, agent('quiet'))
  await settle()
  expect(w.files.size).toBe(0)
})

test('10 parallel spawns write 10 whole lines', async ($, on) => {
  const w = await world($, on)
  const ids = Array.from({ length: 10 }, (_, i) => `q${i}`)
  await Promise.all(ids.map((id) => callAgent($, agent(id))))
  await settle()
  expect(w.logLines().map((l) => l.tool_use_id).sort()).toEqual([...ids].sort())
})

const usage = { input_tokens: 40_000, output_tokens: 2_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
const done = { durationMs: 1, isAborted: false, turnId: 't', reason: 'answer', answer: 'ok' } as const

test('session.start shows ON', async ($, on) => {
  expect((await world($, on)).statuses.at(-1)).toBe('jev ON')
})

test('mode off shows OFF', { options: { mode: 'off' } }, async ($, on) => {
  expect((await world($, on)).statuses.at(-1)).toBe('jev OFF')
})

test('a routed agent turn adds its usage, priced at its model against the parent model', async ($, on) => {
  const w = await world($, on)
  await callAgent($, agent('s1'))
  await $.turn.complete({ ...done, agentId: 'a-s1', usage: { ...usage, model: 'claude-haiku-5-5' } })
  // haiku: 40k*0.1 + 2k*0.5 = $0.005 for the agent; the parent (haiku) costs the same
  expect(w.statuses.at(-1)).toBe('jev ON · haiku·low·t-read · 42k tok $0.005 · vs haiku/? ~$0.005 (0%) · total $0.005 (0%)')
})

test('a haiku request past 100k prompt tokens is costed at 5x', async ($, on) => {
  const big = { input_tokens: 10_000, output_tokens: 2_000, cache_read_input_tokens: 90_000, cache_creation_input_tokens: 1_000, model: 'claude-haiku-5-5' }
  on('turn.step', async function* (_, e) {
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn' as const, usage: big }
  })
  const w = await world($, on)
  await callAgent($, agent('big'))
  for await (const _ of $.turn.step({ turnId: 't', index: 0, model: big.model, messageCount: 1, agentId: 'a-big' } as never));
  await $.turn.complete({ ...done, agentId: 'a-big', usage: big })
  expect(Math.round((w.state.get('savings')?.value as { cost: number }).cost * 1e6)).toBe(15125)
})

test('only the long haiku requests pay 5x, each once, and a woken agent does not pay them again', async ($, on) => {
  const of = (input_tokens: number) => ({ input_tokens, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, model: 'claude-haiku-5-5' })
  let request = of(0)
  on('turn.step', async function* (_, e) {
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn' as const, usage: request }
  })
  const w = await world($, on)
  await callAgent($, agent('mix'))
  const turn = async (...inputs: number[]) => {
    for (const input of inputs) {
      request = of(input)
      for await (const _ of $.turn.step({ turnId: 't', index: 0, model: request.model, messageCount: 1, agentId: 'a-mix' } as never));
    }
    await $.turn.complete({ ...done, agentId: 'a-mix', usage: of(inputs.reduce((a, b) => a + b)) })
  }
  await turn(10_000, 200_000, 200_000)
  await turn(10_000)
  expect(Math.round((w.state.get('savings')?.value as { cost: number }).cost * 1e6)).toBe(202_000)
})

test('on the desktop alone the text stays cleared after an agent and /jev-orc', async ($, on) => {
  on('session.surfaces', () => ({ value: ['desktop'] }))
  on('config.set', (_, e) => ({ value: e.value }))
  const w = await world($, on)
  await callAgent($, agent('d1'))
  await $.turn.complete({ ...done, agentId: 'a-d1', usage: { ...usage, model: 'claude-haiku-5-5' } })
  await $.command.run({ command: 'jev-orc', args: 'off' } as never)
  // the setup, the route, the finished agent and the command
  expect(w.statuses).toEqual([undefined, undefined, undefined, undefined])
})

test('showStatus false: no status line, the mode and the total still reach $.state', { options: { showStatus: false } }, async ($, on) => {
  const w = await world($, on)
  await callAgent($, agent('s1'))
  await $.turn.complete({ ...done, agentId: 'a-s1', usage: { ...usage, model: 'claude-haiku-5-5' } })
  // the load clears a line an earlier load drew; nothing draws one after
  expect(w.statuses).toEqual([undefined])
  expect(w.state.get('mode')?.value).toBe('auto')
  expect(w.state.get('total')?.value).toMatchObject({ agents: 1, cost: 0.005 })
})

test('showStatus false: a reload clears the line at its first turn, once', { options: { showStatus: false } }, async ($, on) => {
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  const w = await world($, on, { start: false })
  await $.turn.start({ text: 'hi', turnId: 'c1' })
  await $.turn.start({ text: 'hi', turnId: 'c2' })
  expect(w.statuses).toEqual([undefined])
})

test('a reload registers the profiles at its first Agent call', async ($, on) => {
  const w = await world($, on, { start: false })
  expect(w.registers).toEqual([])
  await callAgent($, agent('r1'))
  expect(w.registers.length).toBeGreaterThan(0)
  expect(w.spawns[0].subagentType).toBe('jev-orchestrator:t-read')
})

test('a reload speaks the session language at its first Agent call', async ($, on) => {
  const w = await world($, on, { start: false, env: { LANG: 'pt_BR.UTF-8' } })
  await callAgent($, agent('r2'))
  expect(w.toasts).toContain(STRINGS['pt-BR'].toastMissingKey)
})

test('the key status names its source and never holds the key', async ($, on) => {
  const w = await world($, on)
  const status = w.state.get('key')?.value
  expect(status).toEqual({ source: 'TYPESAFE_API_KEY', env: { TYPESAFE_API_KEY: true, JEV_API_KEY: false }, endpoint: 'api.typesafe.ai' })
  expect(JSON.stringify(status)).not.toContain(KEY)
})

test('the key status: the option wins over both variables', { options: { typesafeApiKey: 'fake-option-key' } }, async ($, on) => {
  const w = await world($, on, { env: { TYPESAFE_API_KEY: KEY, JEV_API_KEY: KEY } })
  const status = w.state.get('key')?.value
  expect(status).toMatchObject({ source: 'option', env: { TYPESAFE_API_KEY: true, JEV_API_KEY: true } })
  expect(JSON.stringify(status)).not.toContain('fake-option-key')
})

test('the key status: JEV_API_KEY when TYPESAFE_API_KEY is blank', async ($, on) => {
  const w = await world($, on, { env: { TYPESAFE_API_KEY: '  ', JEV_API_KEY: KEY } })
  expect(w.state.get('key')?.value).toMatchObject({ source: 'JEV_API_KEY', env: { TYPESAFE_API_KEY: false, JEV_API_KEY: true } })
})

test('the key status: none without a key', async ($, on) => {
  const w = await world($, on, { env: {} })
  expect(w.state.get('key')?.value).toMatchObject({ source: 'none', env: { TYPESAFE_API_KEY: false, JEV_API_KEY: false } })
})

test('statusStyle nerd: the last status carries the icons', { options: { statusStyle: 'nerd' } }, async ($, on) => {
  const w = await world($, on)
  await callAgent($, agent('n1'))
  await $.turn.complete({ ...done, agentId: 'a-n1', usage: { ...usage, model: 'claude-haiku-5-5' } })
  expect(w.statuses.at(-1)).toBe(
    '\uf011 jev ON │ \uf0e7 haiku·low·t-read │ \uf1c0 42k tok │ \uf0d6 $0.005 │ \uf0ec vs haiku/? ~$0.005 (0%) │ \uf1da total $0.005 (0%)',
  )
})

test('compareModel fable: priced and named as fable', { options: { compareModel: 'fable' } }, async ($, on) => {
  const w = await world($, on)
  await callAgent($, agent('f1'))
  await $.turn.complete({ ...done, agentId: 'a-f1', usage: { ...usage, model: 'claude-haiku-5-5' } })
  const last = w.statuses.at(-1)!
  expect(last).toContain(' · vs fable ~$')
  expect(last).not.toContain('vs fable/')
})

test('the savings survive a module reload, kept in $.state', async ($, on) => {
  const w = await world($, on)
  w.state.set('savings', { version: 1, value: { agents: 1, tokens: 1000, cost: 0.5, estimated: 1, jevCalls: 0, parent: 'opus', route: '' } })
  await callAgent($, agent('s2'))
  await $.turn.complete({ ...done, agentId: 'a-s2', usage: { ...usage, model: 'claude-haiku-5-5' } })
  expect(w.state.get('savings')?.value).toMatchObject({ agents: 2, tokens: 43_000 })
  expect(w.statuses.at(-1)).toContain('43k tok')
})

test('the total across sessions is kept in $.store and shown', async ($, on) => {
  const w = await world($, on)
  w.store.set(TOTAL_KEY, { agents: 9, tokens: 1000, cost: 1, estimated: 2, jevCalls: 0, parent: 'opus', route: '' })
  await callAgent($, agent('s3'))
  await $.turn.complete({ ...done, agentId: 'a-s3', usage: { ...usage, model: 'claude-haiku-5-5' } })
  expect(w.store.get(TOTAL_KEY)).toMatchObject({ agents: 10, tokens: 43_000, jevCalls: 1 })
  expect(w.statuses.at(-1)).toContain(' · total $1.00 (-50%)')
})

test('each session keeps its savings in the $.store history', async ($, on) => {
  const w = await world($, on)
  w.store.set(HISTORY_KEY, [{ session: 'before', at: 0, tokens: 1000, cost: 1, estimated: 2, parent: 'opus' }])
  await callAgent($, agent('h1'))
  await $.turn.complete({ ...done, agentId: 'a-h1', usage: { ...usage, model: 'claude-haiku-5-5' } })
  await callAgent($, agent('h2'))
  await $.turn.complete({ ...done, agentId: 'a-h2', usage: { ...usage, model: 'claude-haiku-5-5' } })
  const history = w.store.get(HISTORY_KEY) as HistoryEntry[]
  expect(history.map((entry) => entry.session)).toEqual(['before', 'session-1'])
  expect(history[1]).toMatchObject({ tokens: 84_000 })
})

test('a session enters the history only once a routed agent completes', async ($, on) => {
  const w = await world($, on)
  await callAgent($, agent('h0'))
  expect(w.store.has(HISTORY_KEY)).toBe(false)
  await $.turn.complete({ ...done, agentId: 'a-h0', usage: { ...usage, model: 'claude-haiku-5-5' } })
  expect(w.store.get(HISTORY_KEY)).toHaveLength(1)
})

test('a resumed session adds to its history entry instead of replacing it', async ($, on) => {
  const w = await world($, on)
  // A resume keeps the session's id, but the savings in $.state start again from zero.
  w.store.set(HISTORY_KEY, [{ session: 'session-1', at: 0, tokens: 1000, cost: 1, estimated: 2, parent: 'opus' }])
  await callAgent($, agent('r1'))
  await $.turn.complete({ ...done, agentId: 'a-r1', usage: { ...usage, model: 'claude-haiku-5-5' } })
  const history = w.store.get(HISTORY_KEY) as HistoryEntry[]
  expect(history).toHaveLength(1)
  expect(history[0].tokens).toBe(43_000)
  expect(history[0].cost).toBeGreaterThan(1)
  expect(history[0].estimated).toBeGreaterThan(2)
})

test('agents finishing at the same instant both reach the total and the history', async ($, on) => {
  const w = await world($, on, { slowStore: true })
  await callAgent($, agent('q1'))
  await callAgent($, agent('q2'))
  await Promise.all(['a-q1', 'a-q2'].map((agentId) => $.turn.complete({ ...done, agentId, usage: { ...usage, model: 'claude-haiku-5-5' } })))
  expect(w.store.get(TOTAL_KEY)).toMatchObject({ agents: 2, tokens: 84_000 })
  expect((w.store.get(HISTORY_KEY) as HistoryEntry[])[0]).toMatchObject({ tokens: 84_000 })
})

test('a woken agent adds the cost of its later turns and is counted once', async ($, on) => {
  const w = await world($, on)
  await callAgent($, agent('w1'))
  const end = () => $.turn.complete({ ...done, agentId: 'a-w1', usage: { ...usage, model: 'claude-haiku-5-5' } })
  await end()
  await end()
  expect(w.state.get('savings')?.value).toMatchObject({ agents: 1, tokens: 84_000, cost: 0.01 })
  expect(w.store.get(TOTAL_KEY)).toMatchObject({ agents: 1, tokens: 84_000 })
  expect((w.store.get(HISTORY_KEY) as HistoryEntry[])[0]).toMatchObject({ tokens: 84_000 })
})

test('a turn without a routed agent changes nothing', async ($, on) => {
  const w = await world($, on)
  await $.turn.complete({ ...done, agentId: 'stranger', usage: { ...usage, model: 'claude-haiku-5-5' } })
  expect(w.state.has('savings')).toBe(false)
  expect(w.statuses.at(-1)).toBe('jev ON')
})

test('a route or an effort change with no finished agent writes no total', async ($, on) => {
  const s = stepper(on)
  const w = await world($, on)
  await callAgent($, agent('n1'))
  await s.step($, 't', 'claude-sonnet-5-5')
  expect(w.statuses.at(-1)).toBe('jev ON · haiku·low·t-read — high')
  expect(w.store.has(TOTAL_KEY)).toBe(false)
})

test('the JEV calls made before an agent finishes reach the total with it, once', async ($, on) => {
  const w = await world($, on)
  await callAgent($, agent('c1'))
  await callAgent($, agent('c2'))
  const end = (agentId: string) => $.turn.complete({ ...done, agentId, usage: { ...usage, model: 'claude-haiku-5-5' } })
  await end('a-c1')
  expect(w.store.get(TOTAL_KEY)).toMatchObject({ agents: 1, jevCalls: 2 })
  await end('a-c2')
  expect(w.store.get(TOTAL_KEY)).toMatchObject({ agents: 2, jevCalls: 2 })
})

// mainEffort: the test's turn.step hook stands for the API and records the effort each request asked.
function stepper(on: On) {
  const efforts: unknown[] = []
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.step', async function* (_, e) {
    efforts.push(e.effort)
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: null }
  })
  const step = async ($: Engine, turnId: string, model: string, agentId?: string, effort: string | null = 'high') => {
    for await (const _ of $.turn.step({ turnId, index: 0, model, effort: effort ?? undefined, messageCount: 1, agentId } as never));
  }
  // What a request of the agent spawned for this call runs with; its own effort is 'high'.
  const effortOf = async ($: Engine, id: string) => (await step($, 't', 'claude-sonnet-5-5', `a-${id}`), efforts.at(-1))
  return { efforts, step, effortOf }
}

test('mainEffort is off by default: no JEV call, the prompt keeps its effort', async ($, on) => {
  const s = stepper(on)
  const w = await world($, on)
  await $.turn.start({ text: 'commit this', turnId: 'm0' })
  await s.step($, 'm0', 'claude-sonnet-5-5')
  expect(w.bodies).toHaveLength(0)
  expect(s.efforts).toEqual(['high'])
  expect(w.statuses.at(-1)).toBe('jev ON — high')
})

test('mainEffort: JEV sets the main turn effort only, until the turn completes', { options: { mainEffort: true } }, async ($, on) => {
  const s = stepper(on)
  const w = await world($, on)
  await $.turn.start({ text: 'commit this', turnId: 'm1' })
  await s.step($, 'm1', 'claude-sonnet-5-5')
  await s.step($, 'm1', 'claude-sonnet-5-5', 'a-sub')
  await $.turn.complete({ ...done, turnId: 'm1' })
  await s.step($, 'm1', 'claude-sonnet-5-5')
  // deliberation level 0 -> low; a subagent's request and a finished turn keep theirs
  expect(s.efforts).toEqual(['low', 'high', 'high'])
  expect(w.bodies[0].state).toMatchObject({ tarefa: 'commit this', origem: 'the user typing to the coding agent in the main session' })
  expect(w.statuses.at(-1)).toContain('prompt·low')
  // the dash shows the main loop's effort as run, not a subagent's
  expect(w.statuses.at(-1)).toMatch(/ — high$/)
  expect(w.statuses).toContain('jev ON · prompt·low — low')
  expect(w.files.get(`${HOME}/${LOG_PATH}`)).toContain('"outcome":"main"')
})

test("mainEffort: a subagent's start is no typed prompt, so JEV is not asked", { options: { mainEffort: true } }, async ($, on) => {
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  const w = await world($, on)
  await $.turn.start({ text: 'You are the REVIEWER', turnId: 'sub', agentId: 'a-1' })
  expect(w.bodies).toHaveLength(0)
})

test('mainEffort: after a /clear the first prompt goes without the old answer', { options: { mainEffort: true } }, async ($, on) => {
  stepper(on)
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))
  const said = (role: string, text: string) => ({ role, text, toolUses: [] })
  on('session.messages', () => ({ value: [said('assistant', 'old'), said('assistant', 'Should I fix them?'), said('assistant', ''), said('user', 'hm')] }) as never)
  const w = await world($, on)
  await $.turn.complete({ ...done, turnId: 'c1', answer: 'Found 4 issues. Should I fix them?' })
  await $.session.end({ reason: 'clear', sessionId: 's1' } as never)
  await $.turn.start({ text: 'fix the test', turnId: 'c2' })
  expect(w.bodies[0].state.ultima_resposta_do_agente).toBeUndefined()
})

test('mainEffort: the first prompt after a reload reads the last answer from the transcript', { options: { mainEffort: true } }, async ($, on) => {
  stepper(on)
  const said = (role: string, text: string) => ({ role, text, toolUses: [] })
  on('session.messages', () => ({ value: [said('assistant', 'old'), said('assistant', 'Should I fix them?'), said('assistant', ''), said('user', 'hm')] }) as never)
  const w = await world($, on)
  await $.turn.start({ text: 'yes', turnId: 'r1' })
  expect(w.bodies[0].state.ultima_resposta_do_agente).toBe('Should I fix them?')
})

test('mainEffort: maxEffort bounds the pick', { options: { mainEffort: true, maxEffort: 'medium' } }, async ($, on) => {
  const s = stepper(on)
  await world($, on, { jev: () => ({ ...READ_ONLY, deliberation: { score: 4, confidence: 1, probabilities: [0, 0, 0, 0, 1] } }) })
  await $.turn.start({ text: 'design the cache', turnId: 'm2' })
  await s.step($, 'm2', 'claude-opus-5-5')
  // deliberation level 4 asks for max: capped at medium
  expect(s.efforts).toEqual(['medium'])
})

test('mainEffort: JEV reads the main loop\'s last answer beside a short prompt', { options: { mainEffort: true } }, async ($, on) => {
  stepper(on)
  const w = await world($, on)
  await $.turn.complete({ ...done, turnId: 'm6', answer: 'Found 4 issues. Should I fix them?' })
  await $.turn.complete({ ...done, turnId: 'm7', answer: ' ' })
  await $.turn.complete({ ...done, agentId: 'stranger', answer: 'a subagent answer' })
  await $.turn.start({ text: 'yes', turnId: 'm8' })
  expect(w.bodies[0].state).toMatchObject({ tarefa: 'yes', ultima_resposta_do_agente: 'Found 4 issues. Should I fix them?' })
})

test('mainEffort: without JEV the prompt keeps its effort', { options: { mainEffort: true } }, async ($, on) => {
  const s = stepper(on)
  const w = await world($, on, { env: {} })
  await $.turn.start({ text: 'commit this', turnId: 'm3' })
  await s.step($, 'm3', 'claude-sonnet-5-5')
  expect(s.efforts).toEqual(['high'])
  expect(w.files.get(`${HOME}/${LOG_PATH}`)).toContain('"error":"missing_key"')
})

for (const [name, env, outcome] of [['answered', undefined, 'main'], ['without a key', {}, 'skip']] as const) {
  test(`mainEffort: at info the log holds no prompt text, ${name}`, { options: { mainEffort: true } }, async ($, on) => {
    stepper(on)
    const w = await world($, on, { env })
    await $.turn.start({ text: 'my password is hunter2', turnId: 'p1' })
    await settle()
    expect(w.logLines()[0]).toMatchObject({ description: 'main prompt', outcome })
    expect(w.files.get(`${HOME}/${LOG_PATH}`)).not.toContain('hunter2')
  })
}

test('mainEffort: at debug the prompt text is in jev_request only, cut to 200', { options: { mainEffort: true, logLevel: 'debug' } }, async ($, on) => {
  stepper(on)
  const w = await world($, on)
  const text = 'my password is hunter2'.padEnd(400, '.')
  await $.turn.start({ text, turnId: 'p2' })
  await settle()
  expect(w.logLines()[0]).toMatchObject({ description: 'main prompt', jev_request: { tarefa: text.slice(0, 200) } })
})

for (const mark of ['<agent-message from="a-1">', '<task-notification>', '<cross-session-message from="s-2">', '<channel source="slack">', '<teammate-message>', ' <task-notification>']) {
  test(`mainEffort: a turn opening with ${mark} does not ask JEV`, { options: { mainEffort: true } }, async ($, on) => {
    const s = stepper(on)
    const w = await world($, on)
    await $.turn.start({ text: `${mark}\ndone`, turnId: 'h1' })
    await s.step($, 'h1', 'claude-sonnet-5-5')
    await settle()
    expect(w.bodies).toHaveLength(0)
    expect(s.efforts).toEqual(['high'])
    expect(w.logLines()).toHaveLength(0)
  })
}

test('mainEffort: other host tags, and a mark inside the text, still ask JEV', { options: { mainEffort: true } }, async ($, on) => {
  stepper(on)
  const w = await world($, on)
  const texts = ['<system-reminder>x</system-reminder>\nfix it', '<command-message>commit</command-message>', '<bash-input>ls</bash-input>', 'why <task-notification>?']
  for (const [i, text] of texts.entries()) await $.turn.start({ text, turnId: `u${i}` })
  expect(w.bodies.map((b) => b.state.tarefa)).toEqual(texts)
})

test('maxEffort also caps the main prompt\'s own effort, without mainEffort', { options: { maxEffort: 'medium' } }, async ($, on) => {
  const s = stepper(on)
  const w = await world($, on)
  await $.turn.start({ text: 'commit this', turnId: 'm4' })
  await s.step($, 'm4', 'claude-sonnet-5-5')
  await s.step($, 'm4', 'claude-sonnet-5-5', 'a-sub')
  // high -> medium for the main loop; a subagent's request is left to its own routing
  expect(s.efforts).toEqual(['medium', 'high'])
  expect(w.bodies).toHaveLength(0)
})

test('mode=off leaves the main prompt\'s effort untouched', { options: { maxEffort: 'low', mode: 'off' } }, async ($, on) => {
  const s = stepper(on)
  await world($, on)
  await $.turn.start({ text: 'commit this', turnId: 'm5' })
  await s.step($, 'm5', 'claude-sonnet-5-5')
  expect(s.efforts).toEqual(['high'])
})

const ENGINE = { plugin: 'engine', tier: 'core' } as const
const OTHER = { plugin: 'feature-dev', tier: 'user' } as const

test('builtin scope routes Claude Code\'s own agents and leaves a plugin\'s alone', async ($, on) => {
  const s = stepper(on)
  const w = await world($, on)
  await $.agent.offer({ agent: 'Plan', description: 'Software architect agent', source: 'built-in', provider: ENGINE })
  await $.agent.offer({ agent: 'feature-dev:code-reviewer', description: 'Reviews code', source: 'plugin', provider: OTHER })
  await callAgent($, agent('p1', { subagent_type: 'Plan' }))
  await callAgent($, agent('p2', { subagent_type: 'feature-dev:code-reviewer' }))
  expect(w.bodies).toHaveLength(1)
  expect(await s.effortOf($, 'p1')).toBe('low')
  expect(await s.effortOf($, 'p2')).toBe('high')
})

test('builtin scope leaves a .claude/agents agent alone even under a built-in\'s name', async ($, on) => {
  const s = stepper(on)
  const w = await world($, on)
  await $.agent.offer({ agent: 'Explore', description: 'my own explorer', source: 'projectSettings', provider: ENGINE })
  await callAgent($, agent('x1', { subagent_type: 'Explore' }))
  expect(w.bodies).toHaveLength(0)
  expect(await s.effortOf($, 'x1')).toBe('high')
})

test('scope all routes a .claude/agents agent and a plugin agent too', { options: { agentScope: 'all' } }, async ($, on) => {
  const s = stepper(on)
  const w = await world($, on)
  await callAgent($, agent('c1', { subagent_type: 'go-code-reviewer' }))
  await callAgent($, agent('c2', { subagent_type: 'feature-dev:code-reviewer' }))
  expect(w.bodies).toHaveLength(2)
  expect(await s.effortOf($, 'c1')).toBe('low')
  expect(await s.effortOf($, 'c2')).toBe('low')
})

test('JEV reads the host\'s listing line beside the agent name, cut to 120 characters', async ($, on) => {
  const w = await world($, on)
  const listing = `Software architect. ${'x'.repeat(200)}`
  await $.agent.offer({ agent: 'Plan', description: listing, source: 'built-in', provider: ENGINE })
  await callAgent($, agent('h1', { subagent_type: 'Plan' }))
  expect(w.bodies[0].state.agente).toEqual({ tipo: 'Plan', dica: listing.slice(0, 120) })
})

test('agentHints wins over the host\'s listing line', { options: { agentHints: 'Plan=plans, never edits' } }, async ($, on) => {
  const w = await world($, on)
  await $.agent.offer({ agent: 'Plan', description: 'Software architect agent', source: 'built-in', provider: ENGINE })
  await callAgent($, agent('h2', { subagent_type: 'Plan' }))
  expect(w.bodies[0].state.agente).toEqual({ tipo: 'Plan', dica: 'plans, never edits' })
})

test('JEV reads the description without the [jev] marker', async ($, on) => {
  const w = await world($, on)
  await callAgent($, agent('d1', { description: '[jev] read file' }))
  expect(w.bodies[0].state.descricao).toBe('read file')
})

test('a routed Plan keeps its type and gets the model and the effort', async ($, on) => {
  const s = stepper(on)
  const w = await world($, on)
  await $.agent.offer({ agent: 'Plan', description: 'Software architect agent', source: 'built-in', provider: ENGINE })
  await callAgent($, agent('k1', { subagent_type: 'Plan' }))
  expect(await s.effortOf($, 'k1')).toBe('low')
  expect(w.spawns[0].subagentType).toBe('Plan')
  expect(w.spawns[0].model).toBe('haiku')
})

test('scope all: a .claude/agents agent keeps its type, also on the fallback', { options: { agentScope: 'all' } }, async ($, on) => {
  const w = await world($, on, { env: {} })
  await callAgent($, agent('k2', { subagent_type: 'go-code-reviewer' }))
  expect(w.spawns[0].subagentType).toBe('go-code-reviewer')
  expect(w.spawns[0].model).toBe('sonnet')
})

test('claude is generic: it still trades its type for a tool profile', async ($, on) => {
  const w = await world($, on)
  await callAgent($, agent('k3', { subagent_type: 'claude' }))
  expect(w.spawns[0].subagentType).toBe('jev-orchestrator:t-read')
})

test('scope all: a .claude/agents agent named like a generic one keeps its type', { options: { agentScope: 'all' } }, async ($, on) => {
  const s = stepper(on)
  const w = await world($, on)
  await $.agent.offer({ agent: 'Explore', description: 'my own explorer', source: 'projectSettings', provider: ENGINE })
  await callAgent($, agent('s1', { subagent_type: 'Explore' }))
  expect(await s.effortOf($, 's1')).toBe('low')
  expect(w.spawns[0].subagentType).toBe('Explore')
  expect(w.spawns[0].model).toBe('haiku')
})

test('tool.call hands the host the call as it was made, marker included', async ($, on) => {
  const w = await world($, on)
  await callAgent($, agent('same', { description: '[jev] read file' }))
  expect(w.tools[0]).toMatchObject({ description: '[jev] read file', prompt: 'read README', subagent_type: 'general-purpose' })
  expect(w.tools[0].effort).toBeUndefined()
  expect(w.spawns[0].description).toBe('read file')
})

// An agent that started while its spawn has not returned the id.
const inFlight = async ($: Engine, on: On) => {
  const s = stepper(on)
  let release!: () => void
  await world($, on, { hold: new Promise<void>((resolve) => (release = resolve)) })
  const call = callAgent($, agent('t1'))
  await settle()
  const start = (agentId: string, text = 'read README') => $.turn.start({ text, turnId: 't', agentId } as never)
  return { s, start, finish: async () => (release(), await call) }
}

test('every step of a routed agent runs at its effort, the first included', async ($, on) => {
  const { s, start, finish } = await inFlight($, on)
  await start('a-t1')
  expect(await s.effortOf($, 't1')).toBe('low')
  await finish()
  await $.turn.complete({ ...done, agentId: 'a-t1' })
  expect(await s.effortOf($, 't1')).toBe('low')
  expect(await s.effortOf($, 'stranger')).toBe('high')
})

test('a claim by another agent is dropped once the spawn returns its id', async ($, on) => {
  const { s, start, finish } = await inFlight($, on)
  await start('a-other')
  expect(await s.effortOf($, 'other')).toBe('low')
  await finish()
  expect(await s.effortOf($, 'other')).toBe('high')
  expect(await s.effortOf($, 't1')).toBe('low')
})

test('an agent with another prompt does not take the effort of a spawn in flight', async ($, on) => {
  const { s, start, finish } = await inFlight($, on)
  await start('a-other', 'another task')
  await start('a-t1')
  expect(await s.effortOf($, 'other')).toBe('high')
  expect(await s.effortOf($, 't1')).toBe('low')
  await finish()
})

test('a routed agent woken with the same prompt does not take the effort of a new spawn', async ($, on) => {
  const s = stepper(on)
  const opts: World = {}
  await world($, on, opts)
  await callAgent($, agent('t1'))
  let release!: () => void
  opts.hold = new Promise<void>((resolve) => (release = resolve))
  const call = callAgent($, agent('t2'))
  await settle()
  for (const agentId of ['a-t1', 'a-t2']) await $.turn.start({ text: 'read README', turnId: 't', agentId } as never)
  expect(await s.effortOf($, 't2')).toBe('low')
  release()
  await call
})

test('a routed agent on a model without effort keeps none', async ($, on) => {
  const s = stepper(on)
  await world($, on)
  await callAgent($, agent('t1'))
  await s.step($, 't', 'claude-haiku-5-5', 'a-t1', null)
  expect(s.efforts).toEqual([undefined])
})

test('the band redraws when an agent ends, the effort moves and the mode changes', async ($, on) => {
  const s = stepper(on)
  on('config.set', (_, e) => ({ value: e.value }))
  const w = await world($, on, { kitState: true })
  const ui = await $.ui.mount({ plugin: 'jev-orchestrator', surface: 'desktop', component: 'AbovePrompt', props: { hasSurvey: false, isWorking: false, maxRows: 4, bodyColumns: 100, scroll: { offset: 0, bodyRows: 4 }, view: {} } })
  const shows = async (text: RegExp) => {
    await w.clock.advance(1000)
    return (await ui.find({ type: 'Text', text })) !== undefined
  }
  expect(await shows(/^\$0\.005$/)).toBe(false)
  await callAgent($, agent('b1'))
  await $.turn.complete({ ...done, agentId: 'a-b1', usage: { ...usage, model: 'claude-haiku-5-5' } })
  expect(await shows(/^\$0\.005$/)).toBe(true)
  await s.step($, 't', 'claude-sonnet-5-5')
  expect(await shows(/^high$/)).toBe(true)
  await $.command.run({ command: 'jev-orc', args: 'off' } as never)
  expect(await shows(/^jev OFF$/)).toBe(true)
})
