import type { On } from 'claude-code'
import { expect, mock, test, type Engine } from 'claude-code/testing'

type Surfaces = () => readonly ('terminal' | 'desktop')[]

async function host($: Engine, on: On, surfaces: Surfaces) {
  const statuses: (string | undefined)[] = []
  mock.env(on, { HOME: '/home/u' })
  mock.store(on)
  on('session.start', (_, e) => e)
  on('session.attach', (_, e) => ({ clientId: e.clientId }))
  on('session.detach', (_, e) => ({ clientId: e.clientId }))
  on('session.surfaces', () => ({ value: surfaces() }))
  on('agent.register', (_, spec) => ({ value: { agent: `jev-orchestrator:${spec.name}` } }))
  on('ui.status', (_, e) => (statuses.push(e.text), { value: undefined }))
  await $.session.start({ cwd: '/work', surface: null, isInteractive: false })
  return statuses
}

const fails: Surfaces = () => {
  throw new Error('no surfaces')
}
const kept: [string, Surfaces][] = [['with a terminal', () => ['terminal', 'desktop']], ['with no surface', () => []], ['when surfaces fails', fails]]
for (const [name, surfaces] of kept) {
  test(`footer: kept ${name}`, async ($, on) => {
    expect((await host($, on, surfaces)).at(-1)).toContain('jev ON')
  })
}

test('footer: cleared on the desktop alone', async ($, on) => {
  expect(await host($, on, () => ['desktop'])).toEqual([undefined])
})

test('footer: cleared when the desktop joins later, back when it leaves', async ($, on) => {
  let list: readonly 'desktop'[] = []
  const statuses = await host($, on, () => list)
  list = ['desktop']
  await $.session.attach({ surface: 'desktop', clientId: 'd' })
  expect(statuses.at(-1)).toBeUndefined()
  list = []
  await $.session.detach({ surface: 'desktop', clientId: 'd', reason: 'detach' })
  expect(statuses.at(-1)).toContain('jev ON')
})
