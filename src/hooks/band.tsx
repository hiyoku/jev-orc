import type { On } from 'claude-code'
import type { Config } from '../config'
import { abbreviateTokens, percentVs, usd } from '../savings'
import type { Session } from '../session'

const GAP = 2
type Piece = { text: string; color?: string; dim?: boolean; bold?: boolean }
type Part = { key: string; pieces: Piece[] }

// The status outside the terminal. Reading $.state redraws it; nothing may be written while drawing.
export function drawBand(on: On, config: Config, session: Session) {
  const { text } = session
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.surface === 'terminal' || e.props.hasSurvey || !config.showStatus) return next(e)
    // Until this load's setup runs, the held mode is the previous load's.
    const held = (await $.state.get({ plugin: 'jev-orchestrator', key: 'mode' } as const)).value
    const mode = (session.loaded && held) || config.mode
    const savings = (await $.state.get({ plugin: 'jev-orchestrator', key: 'savings' } as const)).value
    const total = (await $.state.get({ plugin: 'jev-orchestrator', key: 'total' } as const)).value
    const effort = (await $.state.get({ plugin: 'jev-orchestrator', key: 'effort' } as const)).value
    const isOff = mode === 'off'
    const parts: Part[] = [{ key: 'mode', pieces: [{ text: '● ', color: isOff ? 'inactive' : 'suggestion', dim: isOff }, { text: isOff ? 'jev OFF' : 'jev ON', dim: isOff }] }]
    if (!isOff) {
      if (savings?.route) parts.push({ key: 'route', pieces: [{ text: savings.route }] })
      if (savings && savings.agents > 0) {
        parts.push({ key: 'usage', pieces: [{ text: abbreviateTokens(savings.tokens) }, { text: ' tok ', dim: true }, { text: usd(savings.cost), bold: true }] })
        // " (-74%)" -> "-74%"; empty when there is nothing to compare.
        const percent = percentVs(savings.cost, savings.estimated).slice(2, -1)
        const color = percent.startsWith('-') ? 'success' : percent.startsWith('+') ? 'warning' : undefined
        const versus = ` vs ${config.compareModel === 'auto' ? savings.parent : config.compareModel}`
        if (percent) parts.push({ key: 'compare', pieces: [{ text: percent, color }, { text: versus, dim: true }] })
      }
      if (total && total.agents > 0) parts.push({ key: 'total', pieces: [{ text: `${text.s.bandTotal} `, dim: true }, { text: `${usd(total.cost)}${percentVs(total.cost, total.estimated)}` }] })
    }
    if (effort) parts.push({ key: 'effort', pieces: [{ text: `${text.s.bandEffort} `, dim: true }, { text: effort }] })
    // Whole parts go, never half a value.
    const columns = () => parts.reduce((sum, part) => sum + GAP + part.pieces.reduce((n, p) => n + p.text.length, 0), -GAP)
    for (const key of ['total', 'route', 'compare', 'effort', 'usage']) {
      if (columns() <= e.props.bodyColumns) break
      const at = parts.findIndex((part) => part.key === key)
      if (at >= 0) parts.splice(at, 1)
    }

    const { Box, Text } = $.ui.resolve(e)
    const line = (
      <Box flexDirection="row" gap={GAP}>
        {parts.map((part) => (
          <Box key={part.key} flexShrink={0}>
            <Text>{part.pieces.map((p) => <Text color={p.color} dimColor={p.dim} bold={p.bold}>{p.text}</Text>)}</Text>
          </Box>
        ))}
      </Box>
    )
    // Keep what other plugins draw beneath; next rejects only where nothing answers.
    const below = await next(e).catch(() => undefined)
    // The engine's own placeholder is never nested: the desktop drops a band that holds it.
    const isDrawn = below && !(typeof below === 'object' && (below as { type?: string }).type === 'engine')
    return isDrawn ? <Box flexDirection="column">{line}{below}</Box> : line
  }).catch(($, e, next) => next(e))
}
