import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { DiffStats, Meter, Triple, Usage } from '../types'

type Limit = { kind: string; percentUsed: number; resetsAt?: string }
type Context = { percent?: number }

const usage = atom({ plugin: 'usage-status', key: 'usage' } as const, null)
const diff = atom({ plugin: 'usage-status', key: 'diff' } as const, null)

const BAR_CELLS = 4
const LIMITS_KEY = 'lastRateLimits'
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

const isLimit = (v: unknown): v is Limit =>
  typeof v === 'object' &&
  v !== null &&
  typeof (v as Limit).kind === 'string' &&
  typeof (v as Limit).percentUsed === 'number' &&
  ((v as Limit).resetsAt === undefined || typeof (v as Limit).resetsAt === 'string')

// A new session gets no rate limits until its first reply, so it shows the
// limits that the last session saved. A limit whose reset time passed starts
// again at 0%, and its next reset time is not known yet.
async function savedLimits($: EngineInterface): Promise<Limit[]> {
  const value = await $.store.get(LIMITS_KEY).catch(() => undefined)
  if (!Array.isArray(value)) return []
  const now = Date.now()
  return value.filter(isLimit).map(l => {
    const reset = l.resetsAt === undefined ? NaN : new Date(l.resetsAt).getTime()
    return !Number.isNaN(reset) && reset <= now ? { kind: l.kind, percentUsed: 0 } : l
  })
}

async function saveLimits($: EngineInterface, limits: readonly Limit[]): Promise<void> {
  if (limits.length === 0) return
  const value = limits.map(l => ({ kind: l.kind, percentUsed: l.percentUsed, resetsAt: l.resetsAt }))
  await $.store.set(LIMITS_KEY, value).catch(() => undefined)
}

const colorFor = (percent: number) =>
  percent >= 85 ? 'error' : percent >= 60 ? 'warning' : 'success'

// Bar of parallelograms: filled cells (▰) and empty cells (▱).
// Any usage above zero shows at least one filled cell.
const barCells = (percent: number): { filled: string; empty: string } => {
  const raw = Math.round((percent / 100) * BAR_CELLS)
  const n = Math.max(percent > 0 ? 1 : 0, Math.min(BAR_CELLS, raw))
  return { filled: '▰'.repeat(n), empty: '▱'.repeat(BAR_CELLS - n) }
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
    const limits = rateLimits.length > 0 ? rateLimits : await savedLimits($)
    await update($, usage, () => toUsage(context, limits))
    await refreshDiff($)
    return result
  })

  on('session.measure', async ($, e, next) => {
    await update($, usage, () => toUsage(e.context, e.rateLimits))
    await saveLimits($, e.rateLimits)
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
      const bar = barCells(m.percent)
      return (
        <Text key={m.label}>
          {index > 0 ? sep : ''}
          <Text dimColor>{`${m.label} `}</Text>
          <Text color={colorFor(m.percent)}>{bar.filled}</Text>
          <Text dimColor>{bar.empty}</Text>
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
