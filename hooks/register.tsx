import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { DiffStats, Meter, Triple, Usage } from '../types'

type Limit = { kind: string; percentUsed: number; resetsAt?: string }
type Context = { percent?: number }

const usage = atom({ plugin: 'usage-status', key: 'usage' } as const, null)
const diff = atom({ plugin: 'usage-status', key: 'diff' } as const, null)

const BAR_CELLS = 6
const EIGHTHS = ['', '▏', '▎', '▍', '▌', '▋', '▊', '▉']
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

// Smooth bar: full blocks plus one partial block, in eighths of a cell.
const barText = (percent: number): string => {
  const eighths = Math.max(0, Math.min(BAR_CELLS * 8, Math.round((percent / 100) * BAR_CELLS * 8)))
  const full = Math.floor(eighths / 8)
  const part = EIGHTHS[eighths % 8] ?? ''
  const used = full + (part === '' ? 0 : 1)
  return '█'.repeat(full) + part + ' '.repeat(BAR_CELLS - used)
}

// In each hunk, a run of removed lines followed by added lines counts as
// modified lines, up to the smaller of the two runs.
const countLines = (patch: string): Triple => {
  const total: Triple = { added: 0, modified: 0, deleted: 0 }
  let minus = 0
  let plus = 0
  const flush = () => {
    const modified = Math.min(minus, plus)
    total.modified += modified
    total.added += plus - modified
    total.deleted += minus - modified
    minus = 0
    plus = 0
  }
  for (const line of patch.split('\n')) {
    if (line.startsWith('-')) {
      if (plus > 0) flush()
      minus += 1
    } else if (line.startsWith('+')) {
      plus += 1
    } else {
      flush()
    }
  }
  flush()
  return total
}

async function readDiff($: EngineInterface): Promise<DiffStats | null> {
  const copy = await $.vcs.detect({ path: await $.session.cwd() })
  if (copy === null) return null

  const status = await $.vcs.status({ path: copy.root, vcs: copy.vcs })
  const changes = await $.vcs.diff({ path: copy.root, vcs: copy.vcs, base: 'head' })
  if (status.changes === undefined || changes.files === undefined) return null

  const files: Triple = { added: 0, modified: 0, deleted: 0 }
  for (const c of status.changes) {
    if (c.state === 'added' || c.state === 'untracked') files.added += 1
    else if (c.state === 'deleted') files.deleted += 1
    else files.modified += 1
  }

  const lines: Triple = { added: 0, modified: 0, deleted: 0 }
  for (const f of changes.files) {
    const counted =
      f.patch === undefined
        ? { added: f.added, modified: 0, deleted: f.removed }
        : countLines(f.patch)
    lines.added += counted.added
    lines.modified += counted.modified
    lines.deleted += counted.deleted
  }
  return { files, lines }
}

async function refreshDiff($: EngineInterface): Promise<void> {
  const stats = await readDiff($).catch(() => null)
  await update($, diff, () => stats)
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    $.ui.status(undefined)
    const { context, rateLimits } = await $.session.usage()
    await update($, usage, () => toUsage(context, rateLimits))
    await refreshDiff($)
    return result
  })

  on('session.measure', async ($, e, next) => {
    await update($, usage, () => toUsage(e.context, e.rateLimits))
    await refreshDiff($)
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const current = await read($, usage)
    const stats = await read($, diff)
    if (e.props.hasSurvey || current === null) return next(e)

    const { Box, Text } = $.ui.resolve(e)
    const sep = <Text dimColor>{'  │  '}</Text>

    const meter = (m: Meter, index: number) => {
      const reset = formatReset(m.resetsAt)
      return (
        <Text key={m.label}>
          {index > 0 ? sep : ''}
          <Text dimColor>{`${m.label} `}</Text>
          <Text color={colorFor(m.percent)} backgroundColor="subtle">
            {barText(m.percent)}
          </Text>
          <Text bold>{` ${String(Math.round(m.percent)).padStart(3)}%`}</Text>
          {reset === null ? '' : <Text dimColor>{` ${reset}`}</Text>}
        </Text>
      )
    }

    const triple = (t: Triple) => (
      <Text>
        <Text color="success">{`+${t.added}`}</Text>
        <Text color="suggestion">{` ±${t.modified}`}</Text>
        <Text color="error">{` -${t.deleted}`}</Text>
      </Text>
    )

    const files = stats?.files
    const hasChanges =
      stats !== null && files !== undefined && files.added + files.modified + files.deleted > 0

    return (
      <Box>
        <Text size="caption" mono tabular wrap="truncate-end">
          {current.meters.map(meter)}
          {hasChanges ? (
            <Text>
              {sep}
              {'🗃️ '}
              {triple(stats.files)}
              {'  📑 '}
              {triple(stats.lines)}
            </Text>
          ) : (
            ''
          )}
        </Text>
      </Box>
    )
  })
}
