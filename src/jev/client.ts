import type { CoreEngineInterface } from 'claude-code'
import { JEV_BACKOFF_MS, JEV_MAX_PAUSE_MS, JEV_RETRIES, JEV_TIMEOUT_MS, type Config } from '../config'
import type { JevAnswers } from './answers'
import { questions } from './questions'
import type { JevState } from './state'

export type JevErrorKind = 'missing_key' | 'timeout' | 'network' | 'bad_payload' | `http_${number}`

// Messages are fixed text: never built from the key, headers or response body.
export class JevError extends Error {
  constructor(readonly kind: JevErrorKind, readonly retryAfterMs = 0) {
    super(`jev: ${kind}`)
  }
}

type JevDollar = Pick<CoreEngineInterface, 'http' | 'env' | 'clock'>

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null

// model: the version that answered, so a calibration never mixes two.
export type JevReply = { answers: JevAnswers; model?: string }

const MODEL_CHARS = 64

// What the TypeSafe SDK retries. A wrong key or a malformed answer would only fail again.
const RETRYABLE = /^(timeout|network|http_(408|429|5\d\d))$/

// The API's own wait, when it names one in milliseconds or seconds; 0 for none or a date.
const retryAfter = (headers: Record<string, string>) =>
  Number(headers['retry-after-ms'] ?? Number(headers['retry-after']) * 1000) || 0

// Pinned, not `jev-latest`: the alias moves, and the cuts in policy.ts read this version's numbers. OpenRouter lists the same one under its own ID.
const modelFor = (endpoint: string) => (/^https:\/\/openrouter\.ai\//i.test(endpoint) ? 'typesafe/jev-1.14' : 'jev-1.14.0')

function parse(text: string): JevReply {
  let body: { answers?: unknown; model?: unknown }
  try { body = JSON.parse(text) } catch { throw new JevError('bad_payload') }
  const a = body?.answers
  if (!isObj(a)) throw new JevError('bad_payload')
  const out: Record<string, unknown> = {}
  for (const [k, q] of Object.entries(questions)) {
    const v = a[k]
    if (!isObj(v)) throw new JevError('bad_payload')
    if (q.type === 'noul') {
      if (!isNum(v.noul)) throw new JevError('bad_payload')
      out[k] = { noul: v.noul }
      continue
    }
    // The API keys each level's probability by its index as a string: "0", "1", ...
    const byLevel = isObj(v.probabilities) ? v.probabilities : {}
    const probabilities = q.criteria.map((_, level) => byLevel[level])
    if (!isNum(v.score) || !isNum(v.confidence) || !probabilities.every(isNum)) throw new JevError('bad_payload')
    out[k] = { score: v.score, confidence: v.confidence, probabilities }
  }
  const model = typeof body.model === 'string' ? body.model.slice(0, MODEL_CHARS) : undefined
  return { answers: out as JevAnswers, model }
}

export async function askJev(
  $: JevDollar,
  state: JevState,
  config: Pick<Config, 'apiKey' | 'endpoint'>,
  // Aborted when the user interrupts: the attempt in flight ends on its own, no other starts.
  signal?: AbortSignal,
): Promise<JevReply> {
  const key = config.apiKey || (await $.env.get('TYPESAFE_API_KEY'))?.trim() || (await $.env.get('JEV_API_KEY'))?.trim()
  if (!key) throw new JevError('missing_key')

  const init = {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: modelFor(config.endpoint), state, questions }),
    timeoutMs: JEV_TIMEOUT_MS,
    // The body and the key go to the configured https URL and nowhere it points to.
    redirect: 'manual' as const,
  }
  const attempt = async () => {
    const startedAt = await $.clock.now()
    const res = await $.http.fetch(config.endpoint, init).catch(async () => {
      // The host rejects both alike: the time it took tells them apart.
      throw new JevError((await $.clock.now()) - startedAt >= JEV_TIMEOUT_MS ? 'timeout' : 'network')
    })
    if (!res.ok) throw new JevError(`http_${res.status}`, retryAfter(res.headers))
    return parse(res.text)
  }

  let paused = 0
  for (let retry = 0; ; retry++) {
    try {
      return await attempt()
    } catch (err) {
      if (!(err instanceof JevError) || !RETRYABLE.test(err.kind) || retry === JEV_RETRIES) throw err
      // Up to a quarter less, so a burst refused together does not come back together.
      const pause = Math.max(JEV_BACKOFF_MS * 2 ** retry * (1 - Math.random() / 4), err.retryAfterMs)
      paused += pause
      if (paused > JEV_MAX_PAUSE_MS) throw err
      await $.clock.sleep(pause, { signal }).catch(() => { throw err })
    }
  }
}
