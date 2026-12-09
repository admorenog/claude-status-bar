import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { ContextDetail, DiffStats, FileDiff, Meter, Triple, Usage } from '../types'

type Limit = { kind: string; percentUsed: number; resetsAt?: string }
type Context = { percent?: number }

const usage = atom({ plugin: 'usage-status', key: 'usage' } as const, null)
// The shape tag declines a diff value that an earlier version stored.
const diff = atom({ plugin: 'usage-status', key: 'diff' } as const, null, { shape: 'diff-3' })
// The path of the file whose changes the Changes pane shows, or null for the list.
const selected = atom({ plugin: 'usage-status', key: 'selected' } as const, null)
const contextDetail = atom({ plugin: 'usage-status', key: 'context' } as const, null)

const DIFF_PANE = 'usage-diff'
const CONTEXT_PANE = 'usage-context'
const LIMITS_KEY = 'lastRateLimits'
const LABELS: Record<string, string> = { five_hour: '5h', seven_day: 'wk' }
// Time left until a reset, in days, hours and minutes: `3d4h12m`, `4h12m`,
// `12m`. Leading zero units are left out.
const formatLeft = (iso: string | undefined, now: number): string | null => {
  if (iso === undefined) return null
  const at = new Date(iso).getTime()
  if (Number.isNaN(at)) return null
  const minutes = Math.max(0, Math.ceil((at - now) / 60_000))
  const d = Math.floor(minutes / 1440)
  const h = Math.floor((minutes % 1440) / 60)
  const m = minutes % 60
  if (d > 0) return `${d}d${h}h${m}m`
  if (h > 0) return `${h}h${m}m`
  return `${m}m`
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

async function readLines($: EngineInterface, path: string): Promise<string[]> {
  const text = await $.fs.read(path).catch(() => '')
  if (text === '') return []
  return text.split('\n').slice(0, text.endsWith('\n') ? -1 : undefined)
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
    // An untracked file has no patch: all its lines are added lines.
    let patch = f.patch
    if (f.isUntracked && !f.isBinary && counted.added === 0) {
      const text = await readLines($, `${copy.root}/${f.path}`)
      counted.added = text.length
      patch = [`@@ new file @@`, ...text.map(l => `+${l}`)].join('\n')
    }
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
    list.push({ path: f.path, state, lines: counted, ...(patch === undefined ? {} : { patch }) })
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
  await update($, selected, () => null)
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

// Approximate width in cells. Emoji take two cells. The desktop app draws
// the bar glyphs about two letters wide.
const width = (text: string, isTerminal: boolean) =>
  [...text.replace(/\uFE0F/g, '')].reduce(
    (n, ch) =>
      n + (/\p{Extended_Pictographic}/u.test(ch) ? 2 : !isTerminal && (ch === '▰' || ch === '▱') ? 2 : 1),
    0,
  )

const tripleText = (t: Triple) => `+${t.added} ±${t.modified} -${t.deleted}`

const rowWidth = (
  meters: readonly Meter[],
  stats: DiffStats | null,
  layout: Layout,
  now: number,
  isTerminal: boolean,
) => {
  const parts = meters.map(m => {
    const reset = layout.resets ? formatLeft(m.resetsAt, now) : null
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
  return width(parts.join(' │ '), isTerminal)
}

// The most detailed layout that fits. The bars go first, then the line
// counts, and the reset times last. The desktop app always shows the diff as
// a short button, and its bars have at most 4 cells.
const chooseLayout = (
  meters: readonly Meter[],
  stats: DiffStats | null,
  columns: number,
  now: number,
  isTerminal: boolean,
): Layout => {
  const layouts: Layout[] = isTerminal
    ? [
        { cells: 8, resets: true, lineCounts: true },
        { cells: 4, resets: true, lineCounts: true },
        { cells: 0, resets: true, lineCounts: true },
        { cells: 0, resets: true, lineCounts: false },
        { cells: 0, resets: false, lineCounts: false },
      ]
    : [
        { cells: 4, resets: true, lineCounts: false },
        { cells: 0, resets: true, lineCounts: false },
        { cells: 0, resets: false, lineCounts: false },
      ]
  return (
    layouts.find(l => rowWidth(meters, stats, l, now, isTerminal) <= columns) ??
    layouts[layouts.length - 1]!
  )
}

// Redraws the row each minute, so the time left until each reset stays current.
let minuteTimer: { cancel: () => void } | undefined

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    $.ui.status(undefined)
    const { context, rateLimits } = await $.session.usage()
    const limits = rateLimits.length > 0 ? rateLimits : await savedLimits($)
    await update($, usage, () => toUsage(context, limits))
    await refreshDiff($)
    minuteTimer?.cancel()
    minuteTimer = $.clock.every(60_000, () => $.ui.invalidate('ui.render'))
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
    const now = Date.now()
    const layout = chooseLayout(current.meters, shown, e.props.bodyColumns, now, isTerminal)
    // The desktop app draws a hotkey as a chip beside the button, which takes
    // room, so the hotkeys are for the terminal only.
    const key = (k: string) => (isTerminal ? { hotkey: k } : {})
    const sep = <Text dimColor>{' │ '}</Text>

    const triple = (t: Triple) => [
      <Text color="success">{`+${t.added}`}</Text>,
      <Text color="suggestion">{` ±${t.modified}`}</Text>,
      <Text color="error">{` -${t.deleted}`}</Text>,
    ]

    const meter = (m: Meter, index: number) => {
      const reset = layout.resets ? formatLeft(m.resetsAt, now) : null
      const bar = barCells(m.percent, layout.cells)
      const label =
        m.label === 'ctx' ? (
          <Button key="ctx" plain dimColor {...key('c')} onPress={() => openContext($)}>
            ctx
          </Button>
        ) : (
          <Text dimColor>{m.label}</Text>
        )
      // A part never shrinks: a part that does not fit is cut at the row's
      // end instead of wrapping its percentage onto a second line.
      return (
        <Box key={m.label} flexDirection="row" flexShrink={0}>
          {index > 0 ? sep : null}
          {label}
          <Text wrap="truncate-end">
            {layout.cells > 0 ? ' ' : ''}
            <Text color={colorFor(m.percent)}>{bar.filled}</Text>
            <Text dimColor>{bar.empty}</Text>
            {` ${Math.round(m.percent)}%`}
            {reset === null ? '' : <Text dimColor>{` ${reset}`}</Text>}
          </Text>
        </Box>
      )
    }

    const diffButton =
      shown === null ? null : (
        <Button key="diff" plain {...key('d')} onPress={() => openDiff($)}>
          {layout.lineCounts
            ? ['🗃️ ', ...triple(shown.files), ' 📑 ', ...triple(shown.lines)]
            : `🗃️ ${fileCount}`}
        </Button>
      )

    return (
      <Box flexDirection="row" flexWrap="nowrap" overflow="hidden" mono>
        {current.meters.map(meter)}
        {diffButton === null ? null : (
          <Box key="diff-part" flexDirection="row" flexShrink={0}>
            {sep}
            {diffButton}
          </Box>
        )}
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: DIFF_PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const isTerminal = e.surface === 'terminal'
    const stats = await read($, diff)
    const list = stats?.list ?? []
    const path = await read($, selected)
    const open = path === null ? undefined : list.find(f => f.path === path)
    const room = Math.max(1, (e.viewport?.rows ?? 24) - 6)
    // The terminal draws a button label as plain text and wraps it, so the
    // path is cut here to the room that is left beside the badge and counts.
    const pathCells = Math.max(8, e.props.bodyColumns - 4 - 18 - 2)
    const shortPath = (path: string) =>
      path.length > pathCells ? `…${path.slice(path.length - (pathCells - 1))}` : path
    const badge = {
      added: { text: 'new', color: 'success' },
      modified: { text: 'mod', color: 'suggestion' },
      deleted: { text: 'del', color: 'error' },
      renamed: { text: 'ren', color: 'suggestion' },
    } as const
    // Each count gets a fixed width, so the columns line up.
    const count = (sign: string, n: number, color: 'success' | 'suggestion' | 'error') => (
      <Box width={6} flexShrink={0} justifyContent="flex-end">
        <Text color={color} dimColor={n === 0}>{`${sign}${n}`}</Text>
      </Box>
    )
    const counts = (t: Triple) => [
      count('+', t.added, 'success'),
      count('±', t.modified, 'suggestion'),
      count('-', t.deleted, 'error'),
    ]

    if (open !== undefined) {
      const MAX = 400
      const rows = (open.patch ?? '').split('\n')
      const first = rows.findIndex(l => l.startsWith('@@'))
      const body = first < 0 ? [] : rows.slice(first)
      const colorOf = (l: string) =>
        l.startsWith('@@') ? 'suggestion' : l.startsWith('+') ? 'success' : l.startsWith('-') ? 'error' : undefined
      return (
        <Box flexDirection="column" mono gap={1}>
          <Box flexDirection="row" gap={1}>
            <Button key="back" {...(isTerminal ? { hotkey: 'b' } : {})} onPress={() => update($, selected, () => null)}>
              ← Back
            </Button>
            <Text bold wrap="truncate-start">{open.path}</Text>
          </Box>
          {body.length === 0 ? (
            <Text dimColor>No text changes to show.</Text>
          ) : (
            <Box flexDirection="column">
              {body.slice(0, MAX).map((l, i) => (
                <Text key={i} color={colorOf(l)} dimColor={colorOf(l) === undefined} wrap="truncate-end">
                  {l === '' ? ' ' : l}
                </Text>
              ))}
              {body.length > MAX ? <Text dimColor>{`${body.length - MAX} more lines`}</Text> : null}
            </Box>
          )}
        </Box>
      )
    }

    return (
      <Box flexDirection="column" mono gap={1}>
        {stats === null || list.length === 0 ? (
          <Text dimColor>No changes since the last commit.</Text>
        ) : (
          <Box flexDirection="column">
            <Box flexDirection="row">
              <Box flexGrow={1}>
                <Text bold>{list.length === 1 ? '1 file changed' : `${list.length} files changed`}</Text>
              </Box>
              {counts(stats.lines)}
            </Box>
            {list.slice(0, room).map((f, i) => (
              // The row is in a hover group: the full path shows over it while
              // the pointer is on the row.
              <Box key={f.path} flexDirection="row" hover={{ scope: `row:${i}` }}>
                <Box width={4} flexShrink={0}>
                  <Text color={badge[f.state].color}>{badge[f.state].text}</Text>
                </Box>
                <Box
                  flexGrow={1}
                  flexShrink={1}
                  minWidth={0}
                  overflow="hidden"
                  {...(isTerminal ? { width: pathCells, flexGrow: 0 } : {})}
                >
                  <Button
                    key={`file:${f.path}`}
                    plain
                    onPress={() => update($, selected, () => f.path)}
                  >
                    {isTerminal ? shortPath(f.path) : <Text wrap="truncate-start">{f.path}</Text>}
                  </Button>
                </Box>
                {counts(f.lines)}
              </Box>
            ))}
            {isTerminal
              ? null
              : list.slice(0, room).map((f, i) => (
                  // The tips come after all rows, so no later row draws over one.
                  <Box
                    key={`tip:${f.path}`}
                    position="absolute"
                    top={i + 2}
                    left={4}
                    display="none"
                    hover={{ scope: `row:${i}`, display: 'flex' }}
                    borderStyle="round"
                    backgroundColor="userMessageBackground"
                    paddingX={1}
                  >
                    <Text>{f.path}</Text>
                  </Box>
                ))}
            {list.length > room ? <Text dimColor>{`${list.length - room} more files`}</Text> : null}
          </Box>
        )}
        <Box flexDirection="row" gap={1}>
          <Button key="refresh" dimColor {...(isTerminal ? { hotkey: 'r' } : {})} onPress={() => refreshDiff($)}>
            Refresh
          </Button>
          {isTerminal ? (
            <Button key="close" role="dismiss" onPress={() => $.ui.close({ id: DIFF_PANE })}>
              Close
            </Button>
          ) : null}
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
          <Button
            key="refresh"
            dimColor
            {...(e.surface === 'terminal' ? { hotkey: 'r' } : {})}
            onPress={() => refreshContext($)}
          >
            Refresh
          </Button>
          {e.surface === 'terminal' ? (
            <Button key="close" role="dismiss" onPress={() => $.ui.close({ id: CONTEXT_PANE })}>
              Close
            </Button>
          ) : null}
        </Box>
      </Box>
    )
  })
}
