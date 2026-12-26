/** @vitest-environment happy-dom */
import { rpcError } from '@agnes/protocol'
import { JsonRpcError, type Session } from '@agnes/sdk/browser'
import { createCatalogTranslator, renderRegion, unmountRegion } from '@agnes/web-ui'
import { flushSync } from 'react-dom'
import { expect, it, vi } from 'vitest'
import { ChangesPanel } from '../src/workbench/changes-panel.js'
import { diffSide, foldDiff, parseDiff } from '../src/workbench/diff-lines.js'
import { workbenchLocaleCatalog } from '../src/workbench/locales.js'
import { changesCount } from '../src/workbench/tab-counts.js'
import { act, deferred } from './workbench-act.js'

const hash = (c: string) => c.repeat(64)
const effect = {
  callSeq: 41,
  resultSeq: 42,
  receiptSeq: 43,
  toolUseId: 'use-write',
  laneId: 'main',
  tool: 'write',
  turn: 3,
  observedAt: '2026-10-14T09:02:11Z',
  decisionId: 'decision',
  enforcement: 'full',
}
const change = (patch: Record<string, unknown>) => ({
  path: 'boot-portal.html',
  kind: 'added',
  basis: 'session',
  added: 412,
  removed: 0,
  diffStatus: 'available',
  freshness: 'current',
  afterRevision: hash('a'),
  currentRevision: hash('a'),
  effects: [effect],
  ...patch,
})
const unchanged = Array.from({ length: 12 }, (_, i) => ` same ${i + 1}`).join('\n')
const themeDiff = `--- a/styles/theme.css\n+++ b/styles/theme.css\n@@ -10,15 +10,15 @@\n-old line\n+new line\n${unchanged}\n-old tail\n+new tail\n`

it('numbers diff lines from hunk headers, folds long unchanged runs and shows one side', () => {
  const rows = parseDiff(themeDiff)
  expect(rows[0]).toEqual({ kind: 'hunk', text: '@@ -10,15 +10,15 @@' })
  expect(rows[1]).toEqual({ kind: 'del', text: 'old line', old: 10 })
  expect(rows[2]).toEqual({ kind: 'add', text: 'new line', new: 10 })
  expect(rows[3]).toEqual({ kind: 'ctx', text: 'same 1', old: 11, new: 11 })
  const folded = foldDiff(rows, new Set())
  const fold = folded.find((row) => row.kind === 'fold')
  expect(fold?.kind === 'fold' && fold.hidden).toHaveLength(6)
  expect(folded).toHaveLength(rows.length - 6 + 1)
  expect(fold?.kind === 'fold' && foldDiff(rows, new Set([fold.id]))).toHaveLength(rows.length)
  // A whole new file has no hunk header and counts from 1.
  expect(parseDiff('+<a>\n+<b>\n')).toEqual([
    { kind: 'add', text: '<a>', new: 1 },
    { kind: 'add', text: '<b>', new: 2 },
  ])
  const long = parseDiff(Array.from({ length: 450 }, (_, i) => `+line ${i}`).join('\n'))
  const tail = foldDiff(long, new Set()).at(-1)
  expect(tail).toMatchObject({ kind: 'fold', id: 'tail' })
  expect(tail?.kind === 'fold' && tail.hidden).toHaveLength(50)
  expect(diffSide(rows, 'before').map((row) => row.kind)).not.toContain('add')
})

it('lists changed files in one row each and opens a numbered diff with versions and a record link', async () => {
  const theme = change({
    path: 'styles/theme.css',
    kind: 'modified',
    added: 34,
    removed: 18,
    freshness: 'changed',
  })
  const scene = change({ path: 'scene.svg', added: undefined, removed: undefined, diffStatus: 'binary' })
  const files = [change({}), theme, scene]
  let currentRevision = hash('c')
  let viewerChanged = false
  const workspaceChanges = vi.fn(async (input: { scope: string; path?: string }) => ({
    scope: input.scope,
    revision: hash('r'),
    observedAt: '2026-10-14T09:03:00Z',
    fromSeq: 1,
    toSeq: 60,
    turn: 3,
    truncated: false,
    unrecorded: true,
    files: input.scope === 'turn' ? [theme] : files,
    ...(input.path === 'styles/theme.css'
      ? { selected: { ...theme, currentRevision, viewerChanged, beforeRevision: hash('b'), diff: themeDiff } }
      : input.path === 'boot-portal.html'
        ? { selected: { ...change({}), beforeRevision: hash('b'), diff: '+<!DOCTYPE html>\n' } }
        : input.path === 'scene.svg'
          ? { selected: { ...scene, beforeRevision: hash('b') } }
          : {}),
  }))
  const original = { revision: currentRevision, text: 'now 1\nnow 2\n', binary: false, truncated: false }
  let finishRead: (() => void) | undefined
  const workspaceRead = vi
    .fn(async (_path: string, _options?: { signal?: AbortSignal }) => original)
    .mockImplementationOnce(
      () =>
        new Promise<typeof original>((resolve) => {
          finishRead = () => resolve(original)
        }),
    )
  const session = { id: 's', workspaceChanges, workspaceRead } as unknown as Session
  const host = document.createElement('div')
  document.body.append(host)
  const context = {
    t: createCatalogTranslator(workbenchLocaleCatalog, 'zh-CN'),
    data: { session, disabled: false, mention: vi.fn(), command: vi.fn() },
  }
  changesCount.read(context)
  const stopCount = changesCount.subscribe(() => {})
  try {
    renderRegion(host, <ChangesPanel context={context} />)
    await vi.waitFor(() => expect(host.querySelectorAll('[data-testid=changed-file]')).toHaveLength(3))
    expect(host.querySelector('[data-testid=changes-summary]')?.textContent).toBe('3 个文件 · +446 −18')
    expect(changesCount.read(context)).toBe(3)
    const [first, second, third] = [...host.querySelectorAll<HTMLElement>('[data-testid=changed-file]')]
    expect(first?.querySelector('.workbench-file-type')?.textContent).toBe('HTML')
    expect(first?.querySelector('.workbench-tag')?.textContent).toBe('新建')
    expect(first?.querySelector('.workbench-diff-count')?.textContent).toBe('+412 −0')
    expect(second?.querySelector('.workbench-changes-dir')?.textContent).toBe('styles/')
    expect(second?.querySelector('.workbench-changes-path strong')?.textContent).toBe('theme.css')
    expect(second?.querySelector('.workbench-tag')?.textContent).toBe('修改')
    const unavailable = third?.querySelector('[data-testid=changed-file-unavailable]')
    expect(unavailable?.textContent).toBe('二进制，无文本差异')
    expect(unavailable?.getAttribute('title')).toBe('此更改包含二进制数据，无法显示文本差异。')
    expect(host.querySelector('.workbench-tab-footer')?.textContent).toContain(
      '有成功操作缺少审阅证据，未显示在这里',
    )
    expect(host.querySelector('.workbench-tab-footer .agh-disclosure-summary')?.textContent).toBe(
      '审阅范围说明',
    )

    flushSync(() => second?.click())
    await vi.waitFor(() => expect(host.querySelector('[data-testid=changes-diff]')).not.toBeNull())
    expect(host.querySelector('[data-path="styles/theme.css"]')?.getAttribute('aria-pressed')).toBe('true')
    expect(host.querySelector('.workbench-change-head')?.textContent).toContain('第 3 轮 · write')
    // Freshness notices sit in a strip under the diff header.
    expect(host.querySelector('.workbench-change-head + .workbench-strip')?.textContent).toBe(
      '此文件在智能体更改记录之后又发生了变化。差异显示已记录的更改。',
    )
    const lines = () => [...host.querySelectorAll<HTMLElement>('.workbench-diff-line')]
    expect(lines()[1]?.dataset.kind).toBe('del')
    const cells = (line: HTMLElement | undefined) =>
      [...(line?.children ?? [])].map((cell) => cell.textContent)
    expect(cells(lines()[1])).toEqual(['10', '', '-', 'old line'])
    expect(cells(lines()[2])).toEqual(['', '10', '+', 'new line'])
    expect(lines()[2]?.dataset.kind).toBe('add')
    expect(host.querySelector('[data-testid=changes-diff-fold]')?.textContent).toBe('展开 6 行未改动内容')
    flushSync(() => (host.querySelector('[data-testid=changes-diff-fold]') as HTMLButtonElement).click())
    expect(host.querySelector('[data-testid=changes-diff-fold]')).toBeNull()
    flushSync(() => (host.querySelector('[data-testid=changes-version-before]') as HTMLInputElement).click())
    expect(lines().map((line) => line.dataset.kind)).not.toContain('add')
    const refresh = () =>
      flushSync(() => host.querySelector<HTMLButtonElement>('[data-testid=changes-refresh]')?.click())
    const preview = () => host.querySelector('.workbench-change-preview')?.textContent
    flushSync(() => (host.querySelector('[data-testid=changes-version-current]') as HTMLInputElement).click())
    await vi.waitFor(() => expect(preview()).toContain(context.t('workbench.files.loading')))
    const [readPath, readOptions] = workspaceRead.mock.lastCall ?? []
    expect(readPath).toBe('styles/theme.css')
    viewerChanged = true
    refresh()
    await vi.waitFor(() => expect(preview()).toContain(context.t('workbench.changes.viewerChanged')))
    expect(preview()).toContain(context.t('workbench.files.loading'))

    currentRevision = hash('d')
    workspaceRead.mockResolvedValueOnce({ ...original, revision: currentRevision, text: 'external edit' })
    refresh()
    await vi.waitFor(() => expect(preview()).toContain('external edit'))
    expect(readOptions?.signal?.aborted).toBe(true)
    finishRead?.()
    viewerChanged = false
    refresh()
    await vi.waitFor(() => expect(preview()).not.toContain(context.t('workbench.changes.viewerChanged')))
    expect(preview()).toContain('external edit')
    expect(preview()).not.toContain('now 2')
    expect(preview()).not.toContain('new line')

    // The read resolves after layout but before passive effects when the frame budget runs out.
    const clock = performance.now.bind(performance)
    let drift = 0
    const timer = vi.spyOn(performance, 'now').mockImplementation(() => clock() + drift)
    workspaceRead.mockImplementationOnce(async () => {
      drift = 30
      return original
    })
    currentRevision = hash('e')
    try {
      refresh()
      await vi.waitFor(() => expect(preview()).toContain(context.t('workbench.error')))
      expect(preview()).not.toContain(context.t('workbench.files.loading'))
    } finally {
      timer.mockRestore()
    }
    expect(preview()).not.toContain('external edit')
    expect(preview()).not.toContain('now 2')
    workspaceRead.mockResolvedValueOnce({ ...original, revision: currentRevision, text: 'latest text' })
    workspaceChanges.mockRejectedValueOnce(new Error('denied'))
    refresh()
    await vi.waitFor(() => expect(host.querySelector('.workbench-change-preview')).toBeNull())
    expect(host.textContent).toContain(context.t('workbench.error'))
    refresh()
    await vi.waitFor(() => expect(preview()).toContain('latest text'))

    currentRevision = hash('f')
    workspaceRead.mockRejectedValueOnce(new Error('read failed'))
    refresh()
    await vi.waitFor(() => expect(preview()).toContain(context.t('workbench.error')))
    expect(preview()).not.toContain('latest text')
    workspaceRead.mockResolvedValueOnce({ ...original, revision: currentRevision, text: 'recovered text' })
    refresh()
    await vi.waitFor(() => expect(preview()).toContain('recovered text'))

    currentRevision = hash('9')
    const pendingFile = deferred<typeof original>()
    workspaceRead.mockReturnValueOnce(pendingFile.promise)
    refresh()
    await vi.waitFor(() => expect(preview()).toContain(context.t('workbench.files.loading')))
    const oldChanges = await workspaceChanges({ scope: 'session', path: 'styles/theme.css' })
    const lagging = deferred<typeof oldChanges>()
    const started = deferred<void>()
    workspaceChanges.mockImplementationOnce(() => {
      started.resolve()
      return lagging.promise
    })
    refresh()
    await started.promise
    await act(async () => pendingFile.reject(new JsonRpcError(rpcError('CAPABILITY_DENIED'))))
    await vi.waitFor(() => expect(preview()).toBeUndefined())
    expect(host.querySelector('[data-testid=changed-file]')).toBeNull()
    await act(async () => lagging.resolve(oldChanges))
    expect(preview()).toBeUndefined()
    refresh()
    await vi.waitFor(() => expect(preview()).toContain('new line'))
    expect((host.querySelector('[data-testid=changes-version-after]') as HTMLInputElement).checked).toBe(true)

    // A new file has no "before" version.
    flushSync(() => host.querySelector<HTMLButtonElement>('[data-path="boot-portal.html"]')?.click())
    await vi.waitFor(() =>
      expect(host.querySelector('[data-testid=changes-diff]')?.textContent).toContain('DOCTYPE'),
    )
    expect((host.querySelector('[data-testid=changes-version-before]') as HTMLInputElement).disabled).toBe(
      true,
    )
    expect((host.querySelector('[data-testid=changes-version-after]') as HTMLInputElement).checked).toBe(true)

    // A binary change says why there is no diff, but its current version can still be read.
    flushSync(() => host.querySelector<HTMLButtonElement>('[data-path="scene.svg"]')?.click())
    await vi.waitFor(() =>
      expect(host.querySelector('.workbench-change-preview')?.textContent).toContain(
        '此更改包含二进制数据，无法显示文本差异。',
      ),
    )
    expect((host.querySelector('[data-testid=changes-version-after]') as HTMLInputElement).disabled).toBe(
      true,
    )
    expect((host.querySelector('[data-testid=changes-version-current]') as HTMLInputElement).disabled).toBe(
      false,
    )

    flushSync(() => (host.querySelector('[data-testid=changes-scope-turn]') as HTMLInputElement).click())
    await vi.waitFor(() => expect(host.querySelectorAll('[data-testid=changed-file]')).toHaveLength(1))
    expect(workspaceChanges).toHaveBeenLastCalledWith(
      { scope: 'turn', path: 'scene.svg' },
      {
        signal: expect.any(AbortSignal),
      },
    )
    // The latest-turn scope never replaces the session's tab count.
    expect(changesCount.read(context)).toBe(3)
  } finally {
    unmountRegion(host)
    host.remove()
    stopCount()
  }
})

it.each(['after', 'current'])(
  'clears the %s preview on a failed changes read and recovers',
  async (version) => {
    const selected = { ...change({}), diff: '+recorded edit\n' }
    let unrecorded = true
    let text = 'current text'
    const workspaceChanges = vi.fn(async () => ({ files: [selected], selected, unrecorded }))
    const session = {
      id: 'review',
      workspaceChanges,
      workspaceRead: async () => ({
        revision: selected.currentRevision,
        text,
        binary: false,
        truncated: false,
      }),
    } as unknown as Session
    const context = {
      t: createCatalogTranslator(workbenchLocaleCatalog, 'en'),
      selection: { sessionId: session.id, path: selected.path },
      data: { session, mention: vi.fn() },
    }
    const host = document.body.appendChild(document.createElement('div'))
    const preview = () => host.querySelector('[data-testid=changes-diff]')?.textContent
    const refresh = () =>
      flushSync(() => host.querySelector<HTMLButtonElement>('[data-testid=changes-refresh]')?.click())
    try {
      renderRegion(host, <ChangesPanel context={context} />)
      await vi.waitFor(() => expect(preview()).toContain('recorded edit'))
      if (version === 'current') {
        flushSync(() =>
          host.querySelector<HTMLInputElement>('[data-testid=changes-version-current]')?.click(),
        )
        await vi.waitFor(() => expect(preview()).toContain('current text'))
        unrecorded = false
        text = 'unexpected reread'
        window.dispatchEvent(new Event('focus'))
        await vi.waitFor(() => expect(host.textContent).toContain(context.t('workbench.changes.footer')))
        expect(preview()).toContain('current text')
      }

      workspaceChanges.mockRejectedValueOnce(new Error('denied'))
      refresh()
      await vi.waitFor(() => expect(host.textContent).toContain(context.t('workbench.error')))
      expect(host.querySelector('[data-testid=changes-summary]')).toBeNull()
      expect(host.querySelector('.workbench-changes-body')?.textContent).toBe('')
      expect(
        host.querySelector(
          '[data-testid=changed-file], [data-testid=changes-mention], [data-testid=changes-provenance]',
        ),
      ).toBeNull()
      expect(host.textContent).toContain(context.t('workbench.changes.footer'))
      text = 'restored text'
      const retry = [...host.querySelectorAll('button')].find(
        (button) => button.textContent === context.t('workbench.retry'),
      )
      flushSync(() => retry?.click())
      await vi.waitFor(() => expect(preview()).toContain(version === 'current' ? text : 'recorded edit'))
      expect(host.textContent).not.toContain(context.t('workbench.error'))
      expect(host.querySelector('[data-testid=changes-mention]')).not.toBeNull()
    } finally {
      unmountRegion(host)
      host.remove()
    }
  },
)

it('cancels only obsolete current file previews across A–B–A, hiding and unmount', async () => {
  const files = [change({}), change({ path: 'second.txt' })]
  const workspaceChanges = vi.fn(async ({ path }: { path?: string }) => ({
    files,
    selected: files.find((file) => file.path === path),
  }))
  const requests: { path: string; signal?: AbortSignal; finish: (text: string) => void }[] = []
  const workspaceRead = vi.fn((path: string, { signal }: { signal?: AbortSignal } = {}) => {
    return new Promise((resolve, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
      requests.push({
        path,
        ...(signal ? { signal } : {}),
        finish: (text) => resolve({ revision: hash('a'), text, binary: false, truncated: false }),
      })
    })
  })
  const session = { id: 's', workspaceChanges, workspaceRead } as unknown as Session
  const host = document.body.appendChild(document.createElement('div'))
  const t = (key: string) => key
  const click = (selector: string) => act(async () => host.querySelector<HTMLElement>(selector)?.click())
  const current = () => click('[data-testid=changes-version-current]')
  const render = (panelVisible: boolean) =>
    act(async () => renderRegion(host, <ChangesPanel context={{ t, data: { session, panelVisible } }} />))
  const open = async (path: string) => {
    await click(`[data-path="${path}"]`)
    await vi.waitFor(() => expect(host.querySelector('[data-testid=changes-version-current]')).not.toBeNull())
    await current()
    expect(requests.at(-1)?.path).toBe(path)
  }
  let hidden = false
  const visibility = vi
    .spyOn(document, 'visibilityState', 'get')
    .mockImplementation(() => (hidden ? 'hidden' : 'visible'))
  const showPage = (visible: boolean) =>
    act(async () => {
      hidden = !visible
      document.dispatchEvent(new Event('visibilitychange'))
    })
  try {
    await render(true)
    await open('boot-portal.html')
    await open('second.txt')
    await open('boot-portal.html')
    expect(requests.map(({ signal }) => signal?.aborted)).toEqual([true, true, false])
    expect(host.textContent).not.toContain('workbench.error')

    await render(false)
    expect(requests.at(-1)?.signal?.aborted).toBe(true)
    expect(requests).toHaveLength(3)
    await render(true)
    expect(requests).toHaveLength(4)
    await showPage(false)
    expect(requests.at(-1)?.signal?.aborted).toBe(true)
    expect(requests).toHaveLength(4)
    await showPage(true)
    expect(requests).toHaveLength(5)
    await act(async () => requests.at(-1)?.finish('current A'))
    expect(host.querySelector('[data-testid=changes-diff]')?.textContent).toContain('current A')
    await click('[data-testid=changes-version-after]')
    await current()
    expect(requests).toHaveLength(6)
    unmountRegion(host)
    expect(requests.at(-1)?.signal?.aborted).toBe(true)
  } finally {
    unmountRegion(host)
    host.remove()
    visibility.mockRestore()
  }
})

it.each([false, true])(
  'pauses changes polling and catches up once (read in flight: %s)',
  async (inFlight) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let hidden = false
    const visibility = vi
      .spyOn(document, 'visibilityState', 'get')
      .mockImplementation(() => (hidden ? 'hidden' : 'visible'))
    let finish: (() => void) | undefined
    const snapshot = {
      scope: 'session',
      files: [change({})],
      revision: 'r',
      observedAt: '2026-10-18T00:00:00Z',
    }
    const workspaceChanges = vi.fn(async (_input: object, _options?: { signal?: AbortSignal }) => {
      if (inFlight && !finish) {
        await new Promise<void>((resolve) => {
          finish = resolve
        })
        return { ...snapshot, files: [change({ path: 'stale-hidden.ts' })] }
      }
      return snapshot
    })
    const session = { id: 'synthetic', workspaceChanges } as unknown as Session
    const host = document.body.appendChild(document.createElement('div'))
    const t = (key: string) => key
    const render = (panelVisible: boolean) =>
      renderRegion(host, <ChangesPanel context={{ t, data: { session, panelVisible } }} />)
    try {
      render(true)
      await vi.advanceTimersByTimeAsync(0)
      expect(workspaceChanges).toHaveBeenCalledTimes(1)
      await act(async () => {
        hidden = true
        document.dispatchEvent(new Event('visibilitychange'))
      })
      await vi.advanceTimersByTimeAsync(9000)
      expect(workspaceChanges).toHaveBeenCalledTimes(1)
      if (inFlight) expect(workspaceChanges.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
      await act(async () => {
        hidden = false
        document.dispatchEvent(new Event('visibilitychange'))
        window.dispatchEvent(new Event('focus'))
      })
      await vi.advanceTimersByTimeAsync(0)
      expect(workspaceChanges).toHaveBeenCalledTimes(2)
      await act(async () => finish?.())
      expect(host.textContent).not.toContain('stale-hidden.ts')
      await vi.advanceTimersByTimeAsync(3000)
      expect(workspaceChanges).toHaveBeenCalledTimes(3)

      let settle!: () => void
      workspaceChanges.mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            settle = () => (inFlight ? reject(new Error('stale')) : resolve({ ...snapshot, files: [] }))
          }),
      )
      await vi.advanceTimersByTimeAsync(3000)
      expect(workspaceChanges).toHaveBeenCalledTimes(4)
      await act(async () => render(false))
      expect(workspaceChanges.mock.calls[3]?.[1]?.signal?.aborted).toBe(true)
      if (!inFlight) await act(async () => settle())
      window.dispatchEvent(new Event('focus'))
      await vi.advanceTimersByTimeAsync(60_000)
      expect(workspaceChanges).toHaveBeenCalledTimes(4)
      expect(host.textContent).toContain('boot-portal.html')
      if (!inFlight) {
        hidden = true
        document.dispatchEvent(new Event('visibilitychange'))
      }
      await act(async () => render(true))
      if (hidden) {
        expect(workspaceChanges).toHaveBeenCalledTimes(4)
        await act(async () => {
          hidden = false
          document.dispatchEvent(new Event('visibilitychange'))
          window.dispatchEvent(new Event('focus'))
        })
        await act(async () => vi.advanceTimersByTimeAsync(0))
      }
      expect(workspaceChanges).toHaveBeenCalledTimes(5)
      if (inFlight) await act(async () => settle())
      expect(host.textContent).toContain('boot-portal.html')
      expect(host.textContent).not.toContain('workbench.error')
      await vi.advanceTimersByTimeAsync(3000)
      expect(workspaceChanges).toHaveBeenCalledTimes(6)
      unmountRegion(host)
      document.dispatchEvent(new Event('visibilitychange'))
      window.dispatchEvent(new Event('focus'))
      await vi.advanceTimersByTimeAsync(9000)
      expect(workspaceChanges).toHaveBeenCalledTimes(6)
    } finally {
      unmountRegion(host)
      host.remove()
      visibility.mockRestore()
      vi.useRealTimers()
    }
  },
)

it('keeps the changes badge bound to its session, workspace and subscribed watermark', async () => {
  const delayed = () => {
    let settle!: (result: { files: unknown[] }) => void
    const result = new Promise<{ files: unknown[] }>((resolve) => {
      settle = resolve
    })
    return { result, finish: (count: number) => settle({ files: Array(count).fill({}) }) }
  }
  const stale = delayed(),
    canceled = delayed(),
    reopened = delayed()
  const workspaceChanges = vi
    .fn(async (_input: object, _options?: { signal?: AbortSignal }) => ({ files: [{}] as unknown[] }))
    .mockImplementationOnce(() => stale.result)
  const a = { id: 'badge', workspaceChanges } as unknown as Session
  const bRead = vi.fn(async (_input: object, _options?: { signal?: AbortSignal }) => ({ files: [{}, {}] }))
  const b = { id: a.id, workspaceChanges: bRead } as unknown as Session
  const context = (session: Session, upto = 1, path = '/synthetic') => ({
    t: (key: string) => key,
    data: { session, timeline: { upto }, workspace: { path } },
  })
  const updated = vi.fn()
  const visibility = vi.spyOn(document, 'visibilityState', 'get')
  let stop = () => {}
  try {
    expect(changesCount.read(context(a))).toBeUndefined()
    await Promise.resolve()
    expect(workspaceChanges).not.toHaveBeenCalled()
    stop = changesCount.subscribe(updated)
    await vi.waitFor(() => expect(workspaceChanges).toHaveBeenCalledTimes(1))
    expect(changesCount.read(context(b))).toBeUndefined()
    expect(workspaceChanges).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => expect(changesCount.read(context(b))).toBe(2))
    expect(workspaceChanges.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
    stale.finish(7)
    expect(changesCount.read(context(b))).toBe(2)
    expect(changesCount.read(context(a))).toBeUndefined()
    await vi.waitFor(() => expect(changesCount.read(context(a))).toBe(1))

    workspaceChanges.mockImplementationOnce(() => canceled.result)
    expect(changesCount.read(context(a, 2))).toBe(1)
    await vi.waitFor(() => expect(workspaceChanges).toHaveBeenCalledTimes(3))
    const pending = workspaceChanges.mock.calls.at(-1)?.[1]?.signal
    const stopSecond = changesCount.subscribe(vi.fn())
    stop()
    expect(pending?.aborted).toBe(false)
    stopSecond()
    expect(pending?.aborted).toBe(true)
    await Promise.resolve()
    expect(changesCount.read(context(a, 2))).toBeUndefined()
    workspaceChanges.mockImplementationOnce(() => reopened.result)
    stop = changesCount.subscribe(updated)
    await vi.waitFor(() => expect(workspaceChanges).toHaveBeenCalledTimes(4))
    canceled.finish(9)
    expect(changesCount.read(context(a, 2))).toBeUndefined()
    reopened.finish(3)
    await vi.waitFor(() => expect(changesCount.read(context(a, 2))).toBe(3))

    expect(changesCount.read(context(a, 2, '/moved'))).toBeUndefined()
    await vi.waitFor(() => expect(changesCount.read(context(a, 2, '/moved'))).toBe(1))
    expect(workspaceChanges).toHaveBeenCalledTimes(5)

    const hidden = delayed()
    workspaceChanges.mockImplementationOnce(() => hidden.result)
    const latest = context(a, 3, '/moved')
    expect(changesCount.read(latest)).toBe(1)
    await vi.waitFor(() => expect(workspaceChanges).toHaveBeenCalledTimes(6))
    visibility.mockReturnValue('hidden')
    document.dispatchEvent(new Event('visibilitychange'))
    expect(workspaceChanges.mock.calls.at(-1)?.[1]?.signal?.aborted).toBe(true)
    hidden.finish(7)
    visibility.mockReturnValue('visible')
    workspaceChanges.mockRejectedValueOnce(new Error('Read refused'))
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.waitFor(() => expect(workspaceChanges).toHaveBeenCalledTimes(7))
    expect(changesCount.read(latest)).toBe(1)
    await Promise.resolve()
    expect(workspaceChanges).toHaveBeenCalledTimes(7)

    const detached = delayed()
    workspaceChanges.mockImplementationOnce(() => detached.result)
    const later = context(a, 4, '/moved')
    expect(changesCount.read(later)).toBe(1)
    await vi.waitFor(() => expect(workspaceChanges).toHaveBeenCalledTimes(8))
    expect(changesCount.read({ t: later.t, data: {} })).toBeUndefined()
    await vi.waitFor(() => expect(workspaceChanges.mock.calls.at(-1)?.[1]?.signal?.aborted).toBe(true))
    detached.finish(9)
    expect(changesCount.read(later)).toBeUndefined()
    await vi.waitFor(() => expect(changesCount.read(later)).toBe(1))
  } finally {
    stop()
    visibility.mockRestore()
    changesCount.read({ t: (key) => key, data: {} })
  }
})

it('keeps the detail poll across ledger updates and isolates the badge from filtered refreshes', async () => {
  const file = change({ path: 'detail.ts' })
  const snapshot = (count: number) => ({
    files: Array.from({ length: count }, (_, index) => change({ path: `file-${index}.ts` })),
    selected: file,
  })
  let finish!: (result: ReturnType<typeof snapshot>) => void
  const oldDetail = new Promise<ReturnType<typeof snapshot>>((resolve) => {
    finish = resolve
  })
  let badgeCount = 1
  const detail = vi.fn(async () => oldDetail)
  const workspaceChanges = vi.fn(async (_input: { path?: string }) => detail())
  const workspaceChangeSummary = vi.fn(async (_mode: string, _options?: { signal?: AbortSignal }) => ({
    mode: 'count',
    count: badgeCount,
    truncated: false,
    unrecorded: false,
  }))
  const session = { id: 'detail-watermark', workspaceChanges, workspaceChangeSummary } as unknown as Session
  const host = document.body.appendChild(document.createElement('div'))
  const t = (key: string) => key
  const selection = { sessionId: session.id, path: file.path, revision: hash('a') }
  const context = (upto: number) => ({ t, selection, data: { session, timeline: { upto } } })
  const render = (upto: number) =>
    act(async () => {
      changesCount.read(context(upto))
      renderRegion(host, <ChangesPanel context={context(upto)} />)
    })
  const stop = changesCount.subscribe(() => {})
  try {
    await render(1)
    expect(detail).toHaveBeenCalledTimes(1)
    expect(workspaceChangeSummary).toHaveBeenCalledWith('count', { signal: expect.any(AbortSignal) })
    expect(workspaceChanges).toHaveBeenCalledWith(
      { path: file.path, expectedRevision: selection.revision, scope: 'session' },
      { signal: expect.any(AbortSignal) },
    )
    for (const upto of [2, 3, 4]) {
      badgeCount = upto
      await render(upto)
    }
    expect(detail).toHaveBeenCalledTimes(1)
    expect(changesCount.read(context(4))).toBe(4)
    await act(async () => finish(snapshot(1)))
    expect(host.querySelector('.workbench-change-name')?.textContent).toBe(file.path)
    expect(changesCount.read(context(4))).toBe(4)

    detail.mockResolvedValueOnce(snapshot(5))
    await act(async () => host.querySelector<HTMLElement>('[data-testid=changes-refresh]')?.click())
    expect(detail).toHaveBeenCalledTimes(2)
    expect(changesCount.read(context(4))).toBe(4)
    expect(workspaceChangeSummary).toHaveBeenCalledTimes(4)
  } finally {
    await act(async () => unmountRegion(host))
    stop()
    host.remove()
  }
})
