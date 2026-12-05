import { expect, test } from 'claude-code/testing'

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

const PATCH = ['--- a/src/a.ts', '+++ b/src/a.ts', '@@ -1,2 +1,3 @@', '-old', '+new', '+more', ' same'].join('\n')

// Each hook here stands for the engine beneath the mod.
const engine = (on: Parameters<Parameters<typeof test>[1]>[1], opened: string[]) => {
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
              },
            }),
      },
      rateLimits: [
        { kind: 'five_hour', percentUsed: 13, resetsAt: '2026-12-05T13:30:00.000Z' },
        { kind: 'seven_day', percentUsed: 55, resetsAt: '2026-12-08T09:00:00.000Z' },
      ],
    },
  }))
  on('vcs.detect', () => ({
    vcs: 'git', root: '/repo', mainRoot: null, revision: 'abc', branch: 'main', defaultBranch: 'main', remote: null,
  }))
  on('vcs.status', () => ({ changes: [{ path: 'src/a.ts', state: 'modified' }], unpublished: 0 }))
  on('vcs.diff', () => ({
    base: 'HEAD',
    files: [
      { path: 'src/a.ts', renamedFrom: null, added: 2, removed: 1, isBinary: false, isUntracked: false, patch: PATCH },
    ],
  }))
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
  expect(await ui.find({ type: 'Text', text: /\d\d\/12 \d\d:\d\d/ })).toBeDefined()
  expect((await ui.find({ key: 'diff' }))?.text).toContain('📑 +1 ±1 -0')
  await ui.unmount()
})

test('a narrow terminal drops the reset times and the line counts', async ($, on) => {
  engine(on, [])
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })

  const ui = await $.ui.mount({ ...band(50), surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /\d\d\/12 \d\d:\d\d/ })).toBeUndefined()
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
    expect(await diffPane.find({ type: 'Text', text: /src\/a\.ts/ })).toBeDefined()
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
