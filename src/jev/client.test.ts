import { expect, test } from 'claude-code/testing'
import { JEV_TIMEOUT_MS, loadConfig } from '../config'
import { askJev, JevError } from './client'
import { questions } from './questions'
import type { JevState } from './state'

const config = loadConfig({}).config
const task: JevState = { tarefa: 'rename x', agente: { tipo: 'general-purpose' }, descricao: 'rename' }
const KEY = 'sk-secret-123'
// The API's shape: a score's probabilities keyed by level index.
const good = {
  model: 'jev-1.14.0',
  answers: {
    complexity: { score: 0.5, confidence: 0.9, probabilities: { 0: 0.5, 1: 0.5, 2: 0, 3: 0 } },
    deliberation: { score: 0, confidence: 1, probabilities: { 0: 1, 1: 0, 2: 0, 3: 0, 4: 0 } }, edits_files: { noul: 0.9 }, runs_shell: { noul: 0 },
    web_research: { noul: 0 }, library_docs: { noul: 0 }, browser: { noul: 0 },
  },
}
// What askJev returns for `good`: each score's probabilities as an array, by level.
const parsed = {
  ...good.answers,
  complexity: { score: 0.5, confidence: 0.9, probabilities: [0.5, 0.5, 0, 0] },
  deliberation: { score: 0, confidence: 1, probabilities: [1, 0, 0, 0, 0] },
}

// Plain fake `$`: the host refuses `$.env/http/clock` calls from modules that the plugin's
// hooks don't import (it scans for them), so askJev is tested through a structural fake.
// Its clock moves only by the pauses slept and by `late()`, a request that ran into its timeout.
function setup(env: Record<string, string>, res: () => Promise<unknown> | unknown, cfg = config, onPause?: () => void) {
  const calls: { url: string; init?: { headers?: Record<string, string>; body?: string; method?: string } }[] = []
  const pauses: number[] = []
  let now = 0
  const $ = {
    env: { get: async (name: string) => env[name] },
    http: {
      fetch: async (url: string, init?: never) => {
        calls.push({ url, init })
        const r = (await res()) as { status: number; text: string; headers?: Record<string, string> }
        return { status: r.status, ok: r.status < 300, headers: r.headers ?? {}, text: r.text }
      },
    },
    clock: { now: async () => now, sleep: async (ms: number, o?: { signal?: AbortSignal }) => { pauses.push(ms); onPause?.(); if (o?.signal?.aborted) throw new Error('aborted'); now += ms } },
  } as unknown as Parameters<typeof askJev>[0]
  const run = async (signal?: AbortSignal) => {
    try { return { ok: await askJev($, task, cfg, signal) } } catch (e) { return { err: e as JevError } }
  }
  const late = () => { now += JEV_TIMEOUT_MS; throw new Error('cancelled') }
  return { run, calls, pauses, late }
}

test('the fixture answers match the questions', () => {
  expect(Object.keys(good.answers)).toEqual(Object.keys(questions))
})

test('success: posts body and bearer header, returns answers', async () => {
  const { run, calls } = setup({ TYPESAFE_API_KEY: KEY }, () => ({ status: 200, text: JSON.stringify(good) }))
  expect((await run()).ok).toEqual({ answers: parsed, model: 'jev-1.14.0' })
  expect(calls[0].url).toBe('https://api.typesafe.ai/v1/systemone')
  expect(calls[0].init?.method).toBe('POST')
  expect(calls[0].init?.headers?.Authorization).toBe(`Bearer ${KEY}`)
  const body = JSON.parse(calls[0].init?.body ?? '')
  expect(body.model).toBe('jev-1.14.0')
  expect(body.state).toEqual(task)
  expect(Object.keys(body.questions).length).toBe(7)
})

test('OpenRouter: the configured endpoint gets its own model ID and the option key', async () => {
  const cfg = loadConfig({ jevEndpoint: 'https://openrouter.ai/api/v1/systemone', typesafeApiKey: 'fake-openrouter-key' }).config
  const { run, calls } = setup({}, () => ({ status: 200, text: JSON.stringify(good) }), cfg)
  expect((await run()).ok).toEqual({ answers: parsed, model: 'jev-1.14.0' })
  expect(calls[0].url).toBe('https://openrouter.ai/api/v1/systemone')
  expect(calls[0].init?.headers?.Authorization).toBe('Bearer fake-openrouter-key')
  expect(JSON.parse(calls[0].init?.body ?? '').model).toBe('typesafe/jev-1.14')
})

test('JEV_API_KEY works as fallback', async () => {
  const { run, calls } = setup({ JEV_API_KEY: KEY }, () => ({ status: 200, text: JSON.stringify(good) }))
  await run()
  expect(calls[0].init?.headers?.Authorization).toBe(`Bearer ${KEY}`)
})

test('the key option wins over both variables', async () => {
  const cfg = loadConfig({ typesafeApiKey: 'fake-option-key' }).config
  const { run, calls } = setup({ TYPESAFE_API_KEY: KEY, JEV_API_KEY: KEY }, () => ({ status: 200, text: JSON.stringify(good) }), cfg)
  await run()
  expect(calls[0].init?.headers?.Authorization).toBe('Bearer fake-option-key')
})

test('a blank key option counts as unset', async () => {
  for (const blank of ['', '  \t ']) {
    const loaded = loadConfig({ typesafeApiKey: blank })
    expect(loaded.config.apiKey).toBeUndefined()
    const { run, calls } = setup({ TYPESAFE_API_KEY: KEY }, () => ({ status: 200, text: JSON.stringify(good) }), loaded.config)
    await run()
    expect(calls[0].init?.headers?.Authorization).toBe(`Bearer ${KEY}`)
  }
})

test('blank key variables count as unset, a padded one is trimmed', async () => {
  const padded = setup({ TYPESAFE_API_KEY: '  \t ', JEV_API_KEY: ` ${KEY} ` }, () => ({ status: 200, text: JSON.stringify(good) }))
  await padded.run()
  expect(padded.calls[0].init?.headers?.Authorization).toBe(`Bearer ${KEY}`)
  const none = setup({ TYPESAFE_API_KEY: ' ', JEV_API_KEY: '' }, () => ({ status: 200, text: '' }))
  expect((await none.run()).err?.kind).toBe('missing_key')
  expect(none.calls.length).toBe(0)
})

test('the key option never reaches the config warnings', () => {
  expect(loadConfig({ typesafeApiKey: 'fake-option-key', mode: 'bogus' }).warnings.join('\n').includes('fake-option-key')).toBe(false)
})

test('missing key', async () => {
  const { run, calls } = setup({}, () => ({ status: 200, text: '' }))
  expect((await run()).err?.kind).toBe('missing_key')
  expect(calls.length).toBe(0)
})

test('no answer in 5 s: the request is cancelled and tried 3 more times, then timeout', async () => {
  const s = setup({ TYPESAFE_API_KEY: KEY }, () => s.late())
  expect((await s.run()).err?.kind).toBe('timeout')
  expect(s.calls).toHaveLength(4)
  expect(s.calls.map((c) => (c.init as { timeoutMs?: number }).timeoutMs)).toEqual([5000, 5000, 5000, 5000])
  // 500 ms doubled each time, up to a quarter less
  expect(s.pauses).toHaveLength(3)
  for (const [i, full] of [500, 1000, 2000].entries()) {
    expect(s.pauses[i]).toBeLessThanOrEqual(full)
    expect(s.pauses[i]).toBeGreaterThanOrEqual(full * 0.75)
  }
})

test('a passing failure is retried until JEV answers', async () => {
  for (const status of [408, 429, 500, 529]) {
    let n = 0
    const { run, calls } = setup({ TYPESAFE_API_KEY: KEY }, () => (++n < 3 ? { status, text: '' } : { status: 200, text: JSON.stringify(good) }))
    expect((await run()).ok?.answers).toEqual(parsed)
    expect(calls).toHaveLength(3)
  }
  let n = 0
  const offline = setup({ TYPESAFE_API_KEY: KEY }, () => { if (++n < 2) throw new Error('offline'); return { status: 200, text: JSON.stringify(good) } })
  expect((await offline.run()).ok?.answers).toEqual(parsed)
})

test('after the last retry the error of that attempt stands', async () => {
  const { run, calls } = setup({ TYPESAFE_API_KEY: KEY }, () => ({ status: 500, text: 'boom' }))
  expect((await run()).err?.kind).toBe('http_500')
  expect(calls).toHaveLength(4)
  const offline = setup({ TYPESAFE_API_KEY: KEY }, () => { throw new Error('offline') })
  expect((await offline.run()).err?.kind).toBe('network')
})

test('an interruption ends the attempts, with the last error', async () => {
  const stop = new AbortController()
  const { run, calls } = setup({ TYPESAFE_API_KEY: KEY }, () => (stop.abort(), { status: 500, text: '' }))
  expect((await run(stop.signal)).err?.kind).toBe('http_500')
  expect(calls).toHaveLength(1)
})

test('an interruption during a pause ends the attempts, with the last error', async () => {
  const stop = new AbortController()
  const { run, calls } = setup({ TYPESAFE_API_KEY: KEY }, () => ({ status: 429, text: '' }), config, () => stop.abort())
  expect((await run(stop.signal)).err?.kind).toBe('http_429')
  expect(calls).toHaveLength(1)
})

test('a redirect is not followed: the key stays with the configured endpoint', async () => {
  const { run, calls } = setup({ TYPESAFE_API_KEY: KEY }, () => ({ status: 307, text: '', headers: { location: 'http://elsewhere.example' } }))
  expect((await run()).err?.kind).toBe('http_307')
  expect(calls).toHaveLength(1)
  expect((calls[0].init as { redirect?: string }).redirect).toBe('manual')
})

test('what would only fail again is not retried', async () => {
  for (const res of [{ status: 401, text: '' }, { status: 422, text: '' }, { status: 200, text: 'not json' }]) {
    const { run, calls } = setup({ TYPESAFE_API_KEY: KEY }, () => res)
    expect((await run()).err).toBeDefined()
    expect(calls).toHaveLength(1)
  }
})

test('Retry-After sets the pause; one the hook cannot afford ends the attempts', async () => {
  let headers: Record<string, string> = { 'retry-after': '2' }
  const limited = () => setup({ TYPESAFE_API_KEY: KEY }, () => ({ status: 429, text: '', headers }))
  const seconds = limited()
  await seconds.run()
  expect(seconds.pauses).toEqual([2000, 2000, 2000])
  headers = { 'retry-after-ms': '3000' }
  const capped = limited()
  expect((await capped.run()).err?.kind).toBe('http_429')
  expect(capped.pauses).toEqual([3000, 3000])
  headers = { 'retry-after': '60' }
  const long = limited()
  await long.run()
  expect(long.calls).toHaveLength(1)
})

test('the answering model is kept as a string, cut, or left out', async () => {
  let model: unknown = 'x'.repeat(100)
  const { run } = setup({ TYPESAFE_API_KEY: KEY }, () => ({ status: 200, text: JSON.stringify({ ...good, model }) }))
  expect((await run()).ok?.model).toBe('x'.repeat(64))
  model = 42
  expect((await run()).ok?.model).toBeUndefined()
})

test('malformed payloads are bad_payload', async () => {
  const bodies = ['not json', '{}', JSON.stringify({ answers: { ...good.answers, browser: { noul: 'x' } } }),
    JSON.stringify({ answers: { ...good.answers, complexity: { score: 1 } } }),
    JSON.stringify({ answers: { ...good.answers, complexity: { score: 1, confidence: 0.9, probabilities: { 0: 1 } } } })]
  let i = 0
  const { run } = setup({ TYPESAFE_API_KEY: KEY }, () => ({ status: 200, text: bodies[i] }))
  for (; i < bodies.length; i++) expect((await run()).err?.kind).toBe('bad_payload')
})

test('the key never appears in an error message', async () => {
  let status = 500
  const { run } = setup({ TYPESAFE_API_KEY: KEY }, () => ({ status, text: `echo ${KEY}` }))
  for (status of [500, 403, 200]) {
    const e = (await run()).err
    expect(e?.message.includes(KEY)).toBe(false)
  }
})
