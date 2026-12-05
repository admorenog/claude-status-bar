import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { ContextDetail, DiffStats, FileDiff, Meter, Triple, Usage } from '../types'

type Limit = { kind: string; percentUsed: number; resetsAt?: string }
type Context = { percent?: number }

const usage = atom({ plugin: 'usage-status', key: 'usage' } as const, null)
// The shape tag declines a diff value that an earlier version stored.
const diff = atom({ plugin: 'usage-status', key: 'diff' } as const, null, { shape: 'diff-2' })
const contextDetail = atom({ plugin: 'usage-status', key: 'context' } as const, null)

const DIFF_PANE = 'usage-diff'
const CONTEXT_PANE = 'usage-context'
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
const barCells = (percent: number, cells: number): { filled: string; empty: string } => {
  if (cells === 0) return { filled: '', empty: '' }
  const raw = Math.round((percent / 100) * cells)
  const n = Math.max(percent > 0 ? 1 : 0, Math.min(cells, raw))
  return { filled: '▰'.repeat(n), empty: '▱'.repeat(cells - n) }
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
  // Only lines inside a hunk count: the file header (`--- a/x`, `+++ b/x`)
  // comes before the first `@@` line.
  let inHunk = false
  for (const line of patch.split('\n')) {
    if (line.startsWith('@@')) {
      flush()
      inHunk = true
    } else if (!inHunk) {
      continue
    } else if (line.startsWith('-')) {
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
  const list: FileDiff[] = []
  for (const f of changes.files) {
    const counted =
      f.patch === undefined
        ? { added: f.added, modified: 0, deleted: f.removed }
        : countLines(f.patch)
    lines.added += counted.added
    lines.modified += counted.modified
    lines.deleted += counted.deleted
    const state =
      f.isUntracked || (f.removed === 0 && f.patch?.includes('--- /dev/null') === true)
        ? 'added'
        : f.patch?.includes('+++ /dev/null') === true
          ? 'deleted'
          : f.renamedFrom !== null
            ? 'renamed'
            : 'modified'
    list.push({ path: f.path, state, lines: counted })
  }
  list.sort((a, b) => a.path.localeCompare(b.path))
  return { files, lines, list }
}

async function refreshDiff($: EngineInterface): Promise<void> {
  const stats = await readDiff($).catch(() => null)
  await update($, diff, () => stats)
}

// The context breakdown that /context shows, estimated locally ('summary'),
// so it sends no request.
async function refreshContext($: EngineInterface): Promise<void> {
  const { context } = await $.session.usage({ breakdown: 'summary' })
  const b = context.breakdown
  const detail: ContextDetail | null =
    b === undefined
      ? null
      : {
          model: b.model,
          total: b.totalTokens,
          max: b.maxTokens,
          rows: b.categories
            .filter(c => c.tokens > 0)
            .map(c => ({ name: c.name, tokens: c.tokens, isDeferred: c.isDeferred }))
            .sort((x, y) => y.tokens - x.tokens),
        }
  await update($, contextDetail, () => detail)
}

const isOpen = async ($: EngineInterface, id: string) =>
  (await $.ui.panes()).some(pane => pane.id === id)

const openDiff = async ($: EngineInterface) => {
  await refreshDiff($)
  await $.ui.open({ id: DIFF_PANE, title: 'Changes' })
}

const openContext = async ($: EngineInterface) => {
  await refreshContext($).catch(() => undefined)
  await $.ui.open({ id: CONTEXT_PANE, title: 'Context' })
}

const formatTokens = (n: number) =>
  n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n)

// One layout of the row: how many bar cells, and which parts show.
type Layout = { cells: number; resets: boolean; lineCounts: boolean }

// Approximate width in cells: emoji take two cells, other characters one.
const width = (text: string) =>
  [...text.replace(/\uFE0F/g, '')].reduce((n, ch) => n + (/\p{Extended_Pictographic}/u.test(ch) ? 2 : 1), 0)

const tripleText = (t: Triple) => `+${t.added} ±${t.modified} -${t.deleted}`

const rowWidth = (meters: readonly Meter[], stats: DiffStats | null, layout: Layout) => {
  const parts = meters.map(m => {
    const reset = layout.resets ? formatReset(m.resetsAt) : null
    const bar = layout.cells > 0 ? ` ${'▰'.repeat(layout.cells)}` : ''
    return `${m.label}${bar} ${Math.round(m.percent)}%${reset === null ? '' : ` ${reset}`}`
  })
  if (stats !== null) {
    const fileCount = stats.files.added + stats.files.modified + stats.files.deleted
    parts.push(
      layout.lineCounts
        ? `🗃️ ${tripleText(stats.files)} 📑 ${tripleText(stats.lines)}`
        : `🗃️ ${fileCount}`,
    )
  }
  return width(parts.join(' │ '))
}

// The widest layout that fits, from the most detail to the least. The desktop
// app draws the bar glyphs wider than a letter, so it uses at most 4 cells and
// always shows the diff as a short button.
const chooseLayout = (
  meters: readonly Meter[],
  stats: DiffStats | null,
  columns: number,
  isTerminal: boolean,
): Layout => {
  const lineCounts = isTerminal
  const layouts: Layout[] = [
    ...(isTerminal ? [{ cells: 8, resets: true, lineCounts }] : []),
    { cells: 4, resets: true, lineCounts },
    { cells: 4, resets: false, lineCounts },
    { cells: 4, resets: false, lineCounts: false },
    { cells: 0, resets: false, lineCounts: false },
  ]
  return layouts.find(l => rowWidth(meters, stats, l) <= columns) ?? layouts[layouts.length - 1]!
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
    if (await isOpen($, CONTEXT_PANE)) await refreshContext($).catch(() => undefined)
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const current = await read($, usage)
    const stats = await read($, diff)
    if (e.props.hasSurvey || current === null) return next(e)

    const { Box, Text, Button } = $.ui.resolve(e)
    const isTerminal = e.surface === 'terminal'
    const fileCount =
      stats === null ? 0 : stats.files.added + stats.files.modified + stats.files.deleted
    const shown = fileCount > 0 ? stats : null
    const layout = chooseLayout(current.meters, shown, e.props.bodyColumns, isTerminal)
    const sep = <Text dimColor>{' │ '}</Text>

    const triple = (t: Triple) => [
      <Text color="success">{`+${t.added}`}</Text>,
      <Text color="suggestion">{` ±${t.modified}`}</Text>,
      <Text color="error">{` -${t.deleted}`}</Text>,
    ]

    const meter = (m: Meter, index: number) => {
      const reset = layout.resets ? formatReset(m.resetsAt) : null
      const bar = barCells(m.percent, layout.cells)
      const label =
        m.label === 'ctx' ? (
          <Button key="ctx" plain dimColor hotkey="c" onPress={() => openContext($)}>
            ctx
          </Button>
        ) : (
          <Text dimColor>{m.label}</Text>
        )
      return [
        index > 0 ? sep : null,
        label,
        <Text>
          {layout.cells > 0 ? ' ' : ''}
          <Text color={colorFor(m.percent)}>{bar.filled}</Text>
          <Text dimColor>{bar.empty}</Text>
          {` ${Math.round(m.percent)}%`}
          {reset === null ? '' : <Text dimColor>{` ${reset}`}</Text>}
        </Text>,
      ]
    }

    const diffButton =
      shown === null ? null : (
        <Button key="diff" plain hotkey="d" onPress={() => openDiff($)}>
          {layout.lineCounts
            ? ['🗃️ ', ...triple(shown.files), ' 📑 ', ...triple(shown.lines)]
            : `🗃️ ${fileCount}`}
        </Button>
      )

    return (
      <Box flexDirection="row" flexWrap="nowrap" overflow="hidden" mono>
        {current.meters.map(meter)}
        {diffButton === null ? null : [sep, diffButton]}
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: DIFF_PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const stats = await read($, diff)
    const list = stats?.list ?? []
    const room = Math.max(1, (e.viewport?.rows ?? 24) - 6)
    const mark = { added: 'A', modified: 'M', deleted: 'D', renamed: 'R' } as const

    return (
      <Box flexDirection="column" mono>
        {stats === null || list.length === 0 ? (
          <Text dimColor>No changes since the last commit.</Text>
        ) : (
          <Text>
            {`${list.length} files  `}
            <Text color="success">{`+${stats.lines.added}`}</Text>
            <Text color="suggestion">{` ±${stats.lines.modified}`}</Text>
            <Text color="error">{` -${stats.lines.deleted}`}</Text>
          </Text>
        )}
        {list.slice(0, room).map(f => (
          <Text key={f.path} wrap="truncate-start">
            <Text dimColor>{`${mark[f.state]} `}</Text>
            <Text color="success">{`+${f.lines.added}`.padStart(5)}</Text>
            <Text color="suggestion">{`±${f.lines.modified}`.padStart(5)}</Text>
            <Text color="error">{`-${f.lines.deleted}`.padStart(5)}</Text>
            {`  ${f.path}`}
          </Text>
        ))}
        {list.length > room ? <Text dimColor>{`${list.length - room} more files`}</Text> : null}
        <Box flexDirection="row" gap={1} marginTop={1}>
          <Button key="refresh" hotkey="r" onPress={() => refreshDiff($)}>
            Refresh
          </Button>
          <Button key="close" role="dismiss" onPress={() => $.ui.close({ id: DIFF_PANE })}>
            Close
          </Button>
        </Box>
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: CONTEXT_PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const detail = await read($, contextDetail)
    const cells = 10

    return (
      <Box flexDirection="column" mono>
        {detail === null ? (
          <Text dimColor>No context breakdown yet.</Text>
        ) : (
          [
            <Text>
              {`${formatTokens(detail.total)} of ${formatTokens(detail.max)} tokens`}
              <Text dimColor>{`  ${detail.model}`}</Text>
            </Text>,
            ...detail.rows.map(r => {
              const percent = detail.max > 0 ? (r.tokens / detail.max) * 100 : 0
              const bar = barCells(percent, cells)
              return (
                <Text key={r.name} dimColor={r.isDeferred}>
                  <Text color={colorFor(percent)}>{bar.filled}</Text>
                  <Text dimColor>{bar.empty}</Text>
                  {` ${formatTokens(r.tokens).padStart(6)} ${percent.toFixed(1).padStart(5)}%  ${r.name}`}
                  {r.isDeferred ? <Text dimColor> (deferred)</Text> : ''}
                </Text>
              )
            }),
          ]
        )}
        <Box flexDirection="row" gap={1} marginTop={1}>
          <Button key="refresh" hotkey="r" onPress={() => refreshContext($)}>
            Refresh
          </Button>
          <Button key="close" role="dismiss" onPress={() => $.ui.close({ id: CONTEXT_PANE })}>
            Close
          </Button>
        </Box>
      </Box>
    )
  })
}
