import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { Meter, Usage } from '../types'

type Limit = { kind: string; percentUsed: number; resetsAt?: string }
type Context = { percent?: number }

const usage = atom({ plugin: 'usage-status', key: 'usage' } as const, null)

const BAR_CELLS = 10
const LABELS: Record<string, string> = { five_hour: '5h', seven_day: 'wk' }
const pad = (n: number) => String(n).padStart(2, '0')

const formatReset = (iso: string | undefined): string | null => {
  if (iso === undefined) return null
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return null
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

const toUsage = (context: Context, rateLimits: readonly Limit[]): Usage => ({
  meters: [
    { label: 'ctx', percent: context.percent ?? 0 },
    ...rateLimits.map(l => ({
      label: LABELS[l.kind] ?? l.kind,
      percent: l.percentUsed,
      resetsAt: l.resetsAt,
    })),
  ],
})

const colorFor = (percent: number) =>
  percent >= 85 ? 'error' : percent >= 60 ? 'warning' : 'success'

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    $.ui.status(undefined)
    const { context, rateLimits } = await $.session.usage()
    await update($, usage, () => toUsage(context, rateLimits))
    return result
  })

  on('session.measure', async ($, e, next) => {
    await update($, usage, () => toUsage(e.context, e.rateLimits))
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const current = await read($, usage)
    if (e.props.hasSurvey || current === null) return next(e)

    const { Box, Text } = $.ui.resolve(e)

    const meter = (m: Meter, index: number) => {
      const filled = Math.max(0, Math.min(BAR_CELLS, Math.round((m.percent / 100) * BAR_CELLS)))
      const reset = formatReset(m.resetsAt)
      return (
        <Text key={m.label} size="caption" mono tabular>
          {index > 0 ? <Text dimColor>{'  │  '}</Text> : ''}
          <Text dimColor>{`${m.label} `}</Text>
          <Text color={colorFor(m.percent)}>{'━'.repeat(filled)}</Text>
          <Text color="subtle">{'━'.repeat(BAR_CELLS - filled)}</Text>
          <Text bold>{` ${String(Math.round(m.percent)).padStart(3)}%`}</Text>
          {reset === null ? '' : <Text dimColor>{` rst ${reset}`}</Text>}
        </Text>
      )
    }

    return (
      <Box>
        <Text size="caption" mono tabular wrap="truncate-end">
          {current.meters.map(meter)}
        </Text>
      </Box>
    )
  })
}
