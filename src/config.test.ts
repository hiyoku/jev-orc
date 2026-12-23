import { expect, test } from 'claude-code/testing'
import { STRINGS, formatWarning } from './i18n'
import { HOOK_BUDGET_MS, JEV_MAX_PAUSE_MS, loadConfig } from './config'

test('defaults', () => {
  const { config, warnings } = loadConfig({})
  expect(warnings).toEqual([])
  expect(config).toMatchObject({ mode: 'auto', maxModel: 'opus', maxEffort: 'xhigh', multiModel: false, mainEffort: false, logLevel: 'info', compareModel: 'auto', statusStyle: 'nerd' })
  expect(config.efforts).toEqual(['low', 'medium', 'high', 'xhigh'])
  expect(config.fallback).toEqual({ model: 'sonnet', effort: 'medium', agent: 'general-purpose' })
})

test('maxEffort cuts the efforts', () => {
  expect(loadConfig({ maxEffort: 'medium' }).config.efforts).toEqual(['low', 'medium'])
  expect(loadConfig({ maxEffort: 'max' }).config.efforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
})

test('the fallback never goes above the maximums', () => {
  expect(loadConfig({ maxModel: 'haiku', maxEffort: 'low' }).config.fallback).toEqual({ model: 'haiku', effort: 'low', agent: 'general-purpose' })
  expect(loadConfig({ maxModel: 'opus', maxEffort: 'max' }).config.fallback).toMatchObject({ model: 'sonnet', effort: 'medium' })
})

test('an invalid value falls back to the default with a warning', () => {
  const { config, warnings } = loadConfig({ mode: 'turbo', maxModel: 'gpt' })
  expect(config.mode).toBe('auto')
  expect(config.maxModel).toBe('opus')
  expect(warnings.map((w) => formatWarning(STRINGS.en, w))).toEqual(['JEV: maxModel=gpt invalid: using opus', 'JEV: mode=turbo invalid: using auto'])
})

test('compareModel and statusStyle accept every valid value', () => {
  for (const compareModel of ['auto', 'haiku', 'sonnet', 'opus', 'fable']) expect(loadConfig({ compareModel }).config.compareModel).toBe(compareModel)
  for (const statusStyle of ['nerd', 'plain']) expect(loadConfig({ statusStyle }).config.statusStyle).toBe(statusStyle)
})

test('an invalid compareModel or statusStyle falls back with a warning that hides the key', () => {
  const { config, warnings } = loadConfig({ compareModel: 'gpt', statusStyle: 'gpt', typesafeApiKey: 'sk-secret' })
  expect(config.compareModel).toBe('auto')
  expect(config.statusStyle).toBe('nerd')
  const texts = warnings.map((w) => formatWarning(STRINGS.en, w))
  expect(texts).toEqual(['JEV: compareModel=gpt invalid: using auto', 'JEV: statusStyle=gpt invalid: using nerd'])
  expect(JSON.stringify(warnings)).not.toContain('sk-secret')
})

test('a blank key is no key', () => {
  expect(loadConfig({ typesafeApiKey: '  ' }).config.apiKey).toBeUndefined()
  expect(loadConfig({ typesafeApiKey: ' k ' }).config.apiKey).toBe('k')
})

test('jevEndpoint: https only; OpenRouter works, plain http falls back with a warning', () => {
  expect(loadConfig({}).config.endpoint).toBe('https://api.typesafe.ai/v1/systemone')
  expect(loadConfig({ jevEndpoint: ' https://openrouter.ai/api/v1/systemone ' }).config.endpoint).toBe('https://openrouter.ai/api/v1/systemone')
  const { config, warnings } = loadConfig({ jevEndpoint: 'http://example.com/systemone' })
  expect(config.endpoint).toBe('https://api.typesafe.ai/v1/systemone')
  expect(warnings).toHaveLength(1)
})

test('the pauses between JEV attempts leave the hook a second of its budget', () => {
  expect(JEV_MAX_PAUSE_MS).toBeLessThanOrEqual(HOOK_BUDGET_MS - 1000)
})

test('agentScope defaults to builtin, accepts all, and falls back with a warning', () => {
  expect(loadConfig({}).config.agentScope).toBe('builtin')
  expect(loadConfig({ agentScope: 'all' }).config.agentScope).toBe('all')
  const { config, warnings } = loadConfig({ agentScope: 'plugins' })
  expect(config.agentScope).toBe('builtin')
  expect(warnings.map((w) => formatWarning(STRINGS.en, w))).toEqual(['JEV: agentScope=plugins invalid: using builtin'])
})

test('agentHints is read as name=text pairs, empty by default', () => {
  expect(loadConfig({}).config.agentHints.size).toBe(0)
  expect(loadConfig({ agentHints: 'go-reviewer=reviews Go|Plan=plans' }).config.agentHints.get('go-reviewer')).toBe('reviews Go')
})

test('maxAgents: no limit by default, a whole number from 0, anything else falls back with a warning', () => {
  expect(loadConfig({}).config.maxAgents).toBe(0)
  expect(loadConfig({ maxAgents: 6 }).config.maxAgents).toBe(6)
  for (const maxAgents of [-1, 1.5, NaN, '6']) {
    const { config, warnings } = loadConfig({ maxAgents })
    expect(config.maxAgents).toBe(0)
    expect(warnings).toHaveLength(1)
  }
})
