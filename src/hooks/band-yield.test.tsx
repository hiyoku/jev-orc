import type { On } from 'claude-code'
import { expect, test, type Engine } from 'claude-code/testing'

const below = (on: On) =>
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>below</Text>
  })
const mount = ($: Engine, surface: 'desktop' | 'terminal' = 'desktop', hasSurvey = false) =>
  $.ui.mount({ plugin: 'jev-orchestrator', surface, component: 'AbovePrompt', props: { hasSurvey, isWorking: false, maxRows: 4, bodyColumns: 100, scroll: { offset: 0, bodyRows: 4 }, view: {} } })
const passes = async (ui: Awaited<ReturnType<typeof mount>>) => {
  expect(await ui.find({ type: 'Text', text: /^below$/ })).toBeDefined()
  expect(await ui.find({ key: 'mode' })).toBeUndefined()
}

test('band: the terminal is left alone', async ($, on) => {
  below(on)
  await passes(await mount($, 'terminal'))
})

test('band: yields to a survey', async ($, on) => {
  below(on)
  await passes(await mount($, 'desktop', true))
})

test('band: showStatus false draws nothing', { options: { showStatus: false } }, async ($, on) => {
  below(on)
  await passes(await mount($))
})

test('band: its own error leaves what is beneath', async ($, on) => {
  // The kit skips a test hook that throws, so the band is made to throw while reading.
  on('state.get', () => ({ value: null }) as never)
  below(on)
  await passes(await mount($))
})

test('band: keeps what is beneath and writes no state', async ($, on) => {
  let writes = 0
  on('state.get', () => ({ value: { value: undefined, version: 0 } }))
  on('state.set', () => (writes++, { value: { isSet: true, version: 1 } }))
  below(on)
  const ui = await mount($)
  expect(await ui.find({ key: 'mode' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^below$/ })).toBeDefined()
  expect(writes).toBe(0)
})

test('band: never nests the engine\'s own placeholder', async ($, on) => {
  on('state.get', () => ({ value: { value: undefined, version: 0 } }))
  on('ui.render', () => ({ type: 'engine', ref: 0 }) as never)
  const ui = await mount($)
  expect(await ui.find({ key: 'mode' })).toBeDefined()
  expect(await ui.find({ type: 'engine' })).toBeUndefined()
})
