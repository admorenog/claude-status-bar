import { expect, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'

const band = (bodyColumns: number) =>
  ({
    plugin: 'usage-status',
    component: 'AbovePrompt',
    props: {
      hasSurvey: false,
      isCollapsed: false,
      isWorking: false,
      maxRows: 10,
      bodyColumns,
      scroll: { offset: 0, bodyRows: 10 },
      view: {},
    },
  }) as const

const pane = (requestId: string) =>
  ({
    plugin: 'usage-status',
    component: 'Pane',
    requestId,
    props: {
      title: requestId,
      isFocused: false,
      bodyColumns: 80,
      placement: 'dock',
      scroll: { offset: 0, bodyRows: 20 },
      view: {},
    },
  }) as const

// A reset time a whole number of minutes from now, less a few seconds.
const inMinutes = (m: number) => new Date(Date.now() + m * 60_000 - 5_000).toISOString()

const PATCH = ['--- a/src/a.ts', '+++ b/src/a.ts', '@@ -1,2 +1,3 @@', '-old', '+new', '+more', ' same'].join('\n')

// Each hook here stands for the engine beneath the mod.
type Change = {
  status: { path: string; state: 'modified' | 'untracked' }[]
  files: Record<string, unknown>[]
}

const MODIFIED: Change = {
  status: [{ path: 'src/a.ts', state: 'modified' }],
  files: [
    { path: 'src/a.ts', renamedFrom: null, added: 2, removed: 1, isBinary: false, isUntracked: false, patch: PATCH },
  ],
}

const engine = (on: Parameters<TestBody>[1], opened: string[], change: Change = MODIFIED) => {
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('session.usage', (_, e) => ({
    value: {
      startedAt: 0,
      context: {
        window: 200000,
        percent: 12,
        ...(e.breakdown === undefined
          ? {}
          : {
              breakdown: {
                categories: [
                  { name: 'Messages', tokens: 18000, color: 'blue', isDeferred: false, kind: 'messages' },
                  { name: 'System tools', tokens: 6000, color: 'gray', isDeferred: false, kind: 'tools' },
                ],
                totalTokens: 24000,
                maxTokens: 200000,
                model: 'claude-opus-5-5',
              } as never,
            }),
      },
      rateLimits: [
        { kind: 'five_hour', percentUsed: 13, resetsAt: inMinutes(2 * 60 + 13) },
        { kind: 'seven_day', percentUsed: 55, resetsAt: inMinutes(2 * 1440 + 20 * 60 + 40) },
      ],
    },
  }))
  on('vcs.detect', () => ({
    vcs: 'git', root: '/repo', mainRoot: null, revision: 'abc', branch: 'main', defaultBranch: 'main', remote: null,
  }))
  on('vcs.status', () => ({ changes: change.status, unpublished: 0 }))
  on('vcs.diff', () => ({ base: 'HEAD', files: change.files }) as never)
  on('fs.read', () => ({ value: 'one\ntwo\nthree\n' }))
  on('ui.open', (_, e) => {
    opened.push(e.id)
    return { value: { isPlaced: true } }
  })
  on('ui.panes', () => ({ value: [] }))
  on('ui.status', () => ({ value: undefined }))
}

test('a wide terminal shows 8 cells, reset times and line counts', async ($, on) => {
  engine(on, [])
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })

  const ui = await $.ui.mount({ ...band(200), surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /▰▱▱▱▱▱▱▱ 12%/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /55% \d+d\d+h\d+m/ })).toBeDefined()
  expect((await ui.find({ key: 'diff' }))?.text).toContain('📑 +1 ±1 -0')
  await ui.unmount()
})

test('the reset shows the time left, in days, hours and minutes', async ($, on) => {
  engine(on, [])
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })

  const ui = await $.ui.mount({ ...band(200), surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /55% 2d20h40m/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /13% 2h13m/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /\d\d\/12/ })).toBeUndefined()
  await ui.unmount()
})

test('a medium terminal drops the bars before the reset times', async ($, on) => {
  engine(on, [])
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })

  const ui = await $.ui.mount({ ...band(75), surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /▰|▱/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /55% \d+d\d+h\d+m/ })).toBeDefined()
  await ui.unmount()
})

test('a narrow terminal drops the reset times and the line counts', async ($, on) => {
  engine(on, [])
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })

  const ui = await $.ui.mount({ ...band(40), surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /\d+h\d+m/ })).toBeUndefined()
  expect((await ui.find({ key: 'diff' }))?.text).toBe('🗃️ 1')
  await ui.unmount()
})

test('the desktop shows 4 cells and a short diff button', async ($, on) => {
  engine(on, [])
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })

  const ui = await $.ui.mount({ ...band(200), surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /▰▱▱▱ 12%/ })).toBeDefined()
  expect((await ui.find({ key: 'diff' }))?.text).toBe('🗃️ 1')
  await ui.unmount()
})

test('the buttons open the diff and context panes, on every surface', async ($, on) => {
  const opened: string[] = []
  engine(on, opened)
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })

  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...band(200), surface })
    await ui.press({ key: 'diff' })
    await ui.press({ key: 'ctx' })
    await ui.unmount()

    const diffPane = await $.ui.mount({ ...pane('usage-diff'), surface })
    expect(await diffPane.find({ key: 'file:src/a.ts' })).toBeDefined()
    await diffPane.unmount()

    const contextPane = await $.ui.mount({ ...pane('usage-context'), surface })
    expect(await contextPane.find({ type: 'Text', text: /24\.0k of 200\.0k tokens/ })).toBeDefined()
    expect(await contextPane.find({ type: 'Text', text: /Messages/ })).toBeDefined()
    await contextPane.unmount()
  }
  expect(opened).toEqual([
    'usage-diff', 'usage-context', 'usage-diff', 'usage-context',
    'usage-diff', 'usage-context', 'usage-diff', 'usage-context',
  ])
})

test('the Changes pane counts the lines of an untracked file', async ($, on) => {
  engine(on, [], {
    status: [{ path: 'NOTES.md', state: 'untracked' }],
    files: [{ path: 'NOTES.md', renamedFrom: null, added: 0, removed: 0, isBinary: false, isUntracked: true }],
  })
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })

  const ui = await $.ui.mount({ ...pane('usage-diff'), surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: '1 file changed' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'new' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '+3' })).toBeDefined()
  await ui.unmount()
})

test('pressing a file shows its changes, and Back returns to the list', async ($, on) => {
  engine(on, [])
  await $.session.start({ cwd: '/repo', surface: 'desktop', isInteractive: true })

  const ui = await $.ui.mount({ ...pane('usage-diff'), surface: 'desktop' })
  await ui.press({ key: 'file:src/a.ts' })
  expect(await ui.find({ type: 'Text', text: '+new' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '-old' })).toBeDefined()
  await ui.press({ key: 'back' })
  expect(await ui.find({ type: 'Text', text: '1 file changed' })).toBeDefined()
  await ui.unmount()
})

test('in the terminal a long path is cut at its start with an ellipsis', async ($, on) => {
  engine(on, [], {
    status: [{ path: 'src/very/long/folder/name/file.ts', state: 'untracked' }],
    files: [
      { path: 'src/very/long/folder/name/file.ts', renamedFrom: null, added: 0, removed: 0, isBinary: false, isUntracked: true },
    ],
  })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })

  const ui = await $.ui.mount({ ...pane('usage-diff'), props: { ...pane('usage-diff').props, bodyColumns: 40 }, surface: 'terminal' })
  expect((await ui.find({ key: 'file:src/very/long/folder/name/file.ts' }))?.text).toMatch(/^….*file\.ts$/)
  await ui.unmount()
})
