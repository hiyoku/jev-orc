import type { On } from 'claude-code'
import { expect, test, type Engine } from 'claude-code/testing'

const SAVINGS = { agents: 1, tokens: 42_000, cost: 0.005, estimated: 0.02, jevCalls: 1, parent: 'opus', route: 'haiku·low·t-read' }
const HELD = { mode: 'auto', savings: SAVINGS, total: { ...SAVINGS, agents: 9, cost: 1, estimated: 2 }, effort: 'high' }

async function band($: Engine, on: On, held: Record<string, unknown> = HELD, bodyColumns = 100) {
  on('state.get', (_, e) => ({ value: { value: held[e.key], version: 0 } }))
  const ui = await $.ui.mount({ plugin: 'jev-orchestrator', surface: 'desktop', component: 'AbovePrompt', props: { hasSurvey: false, isWorking: false, maxRows: 4, bodyColumns, scroll: { offset: 0, bodyRows: 4 }, view: {} } })
  const keys = (await ui.findAll({ type: 'Box' })).flatMap((box) => box.key ?? [])
  const leaf = async (text: RegExp) => (await ui.find({ type: 'Text', text }))?.props
  return { ui, keys, leaf }
}

test('band: every part in order, savings in success, cost bold', async ($, on) => {
  const b = await band($, on)
  expect(b.keys).toEqual(['mode', 'route', 'usage', 'compare', 'total', 'effort'])
  expect((await b.leaf(/^-75%$/))?.color).toBe('success')
  expect((await b.leaf(/^\$0\.005$/))?.bold).toBe(true)
  expect(await b.leaf(/^\$1\.00 \(-50%\)$/)).toBeDefined()
})

test('band: no agent yet shows the mode alone', async ($, on) => {
  const b = await band($, on, { mode: 'auto' })
  expect(b.keys).toEqual(['mode'])
  expect(await b.ui.find({ text: /\?|null|\$0\.00/ })).toBeUndefined()
})

// HELD still says auto, as a reload by /config leaves it until the setup runs.
test('band: off keeps the dim dot, jev OFF and the effort', { options: { mode: 'off' } }, async ($, on) => {
  const b = await band($, on)
  expect(b.keys).toEqual(['mode', 'effort'])
  expect((await b.leaf(/^● $/))?.color).toBe('inactive')
  expect((await b.leaf(/^jev OFF$/))?.dimColor).toBe(true)
})

test('band: costing more is a warning', async ($, on) => {
  const b = await band($, on, { ...HELD, savings: { ...SAVINGS, cost: 0.03 } })
  expect((await b.leaf(/^\+50%$/))?.color).toBe('warning')
})

test('band: an unknown comparison is hidden', async ($, on) => {
  const b = await band($, on, { ...HELD, savings: { ...SAVINGS, estimated: null, parent: '?' } })
  expect(b.keys).toEqual(['mode', 'route', 'usage', 'total', 'effort'])
  expect(await b.ui.find({ text: /\?|null/ })).toBeUndefined()
})

for (const [columns, keys] of [
  [80, ['mode', 'route', 'usage', 'compare', 'effort']],
  [60, ['mode', 'usage', 'compare', 'effort']],
] as const) {
  test(`band: ${columns} columns drop whole parts`, async ($, on) => {
    expect((await band($, on, HELD, columns)).keys).toEqual(keys)
  })
}
