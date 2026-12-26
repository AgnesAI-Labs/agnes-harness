/** @vitest-environment happy-dom */

import { META_KEY, rpcError } from '@agnes/protocol'
import { type Client, JsonRpcError } from '@agnes/sdk/browser'
import { homeNavigation } from '@agnes/web-client'
import { afterEach, expect, it, vi } from 'vitest'
import { installBackendFrameBridge } from '../src/backends/frame-bridge.js'
import * as frameContext from '../src/backends/frame-context.js'
import { executeLocalBackendCommand, installWorkbenchHistory } from '../src/backends/local-workbench-bus.js'
import { bindHomeRouting } from '../src/pages/host.js'

afterEach(() => {
  vi.useRealTimers()
  homeNavigation.close()
  history.replaceState(null, '', '/')
})

it.each(['supported', 'old', 'mismatch', 'local'] as const)(
  'negotiates display labels on cloud frames, caches capability/downgrade, and skips polling on native local (%s)',
  async (mode) => {
    vi.useFakeTimers()
    const frame = vi
      .spyOn(frameContext, 'backendFrame')
      .mockReturnValue(
        mode === 'local' ? undefined : { parentOrigin: location.origin, remote: 'http://cloud.test:8443' },
      )
    const publish = vi.spyOn(window.parent, 'postMessage')
    const initialize = vi.fn(async () => ({
      capabilities: { _meta: { [META_KEY]: { sessionPromptTitles: mode !== 'old' } } },
    }))
    const list = vi.fn(async (params: { includePromptTitles?: boolean }) => {
      if (mode === 'mismatch' && params.includePromptTitles)
        throw new JsonRpcError(
          rpcError('INVALID_PARAMS', {
            code: 'UNKNOWN_KEY',
            key: 'includePromptTitles',
            path: '/includePromptTitles',
          }),
        )
      return { items: [] }
    })
    const client = {
      initialize,
      on: () => () => {},
      session: { list, activity: async () => ({ items: [] }) },
    } as unknown as Client
    const stop = installBackendFrameBridge(client)
    try {
      window.dispatchEvent(new CustomEvent('agnes:backend-frame-ready'))
      if (mode === 'local') {
        await vi.advanceTimersByTimeAsync(15_000)
        expect(initialize).not.toHaveBeenCalled()
        expect(list).not.toHaveBeenCalled()
        expect(publish).not.toHaveBeenCalled()
        return
      }
      await vi.waitFor(() =>
        expect(
          publish.mock.calls.some(([message]) => message.kind === 'state' && message.snapshot.connected),
        ).toBe(true),
      )
      expect(list.mock.calls.map(([params]) => params.includePromptTitles)).toEqual(
        mode === 'mismatch' ? [true, undefined] : [mode === 'supported' ? true : undefined],
      )
      await vi.advanceTimersByTimeAsync(15_000)
      expect(initialize).toHaveBeenCalledTimes(1)
      expect(list.mock.calls.at(-1)?.[0].includePromptTitles).toBe(mode === 'supported' ? true : undefined)
      expect(list).toHaveBeenCalledTimes(mode === 'mismatch' ? 3 : 2)
    } finally {
      stop()
      publish.mockRestore()
      frame.mockRestore()
    }
  },
)

it.each([
  rpcError('CAPABILITY_DENIED'),
  rpcError('INVALID_PARAMS', { code: 'UNKNOWN_KEY', key: 'limit', path: '/limit' }),
  rpcError('INVALID_PARAMS', { code: 'TYPE', key: 'includePromptTitles', path: '/includePromptTitles' }),
])('does not downgrade unrelated display-list errors ($data.code)', async (failure) => {
  const frame = vi.spyOn(frameContext, 'backendFrame').mockReturnValue({
    parentOrigin: location.origin,
    remote: 'http://cloud.test:8443',
  })
  const publish = vi.spyOn(window.parent, 'postMessage')
  const list = vi.fn(async () => {
    throw new JsonRpcError(failure)
  })
  const client = {
    initialize: async () => ({ capabilities: { _meta: { [META_KEY]: { sessionPromptTitles: true } } } }),
    on: () => () => {},
    session: { list, activity: async () => ({ items: [] }) },
  } as unknown as Client
  const stop = installBackendFrameBridge(client)
  try {
    window.dispatchEvent(new CustomEvent('agnes:backend-frame-ready'))
    await vi.waitFor(() =>
      expect(publish.mock.calls.some(([message]) => message.kind === 'state' && message.snapshot.error)).toBe(
        true,
      ),
    )
    expect(list).toHaveBeenCalledTimes(1)
  } finally {
    stop()
    publish.mockRestore()
    frame.mockRestore()
  }
})

it('does not start a display-list read when disposed during capability negotiation', async () => {
  let release = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const initialize = vi.fn(async () => {
    await gate
    return { capabilities: {} }
  })
  const list = vi.fn(async () => ({ items: [] }))
  const frame = vi
    .spyOn(frameContext, 'backendFrame')
    .mockReturnValue({ parentOrigin: location.origin, remote: 'http://cloud.test:8443' })
  const stop = installBackendFrameBridge({
    initialize,
    on: () => () => {},
    session: { list },
  } as unknown as Client)
  try {
    window.dispatchEvent(new CustomEvent('agnes:backend-frame-ready'))
    expect(initialize).toHaveBeenCalledTimes(1)
    stop()
    release()
    await initialize.mock.results[0]?.value
    expect(list).not.toHaveBeenCalled()
  } finally {
    stop()
    release()
    frame.mockRestore()
  }
})

it('uses the existing cloud history entry for a workbench session command', () => {
  const remote = 'http://cloud.test:8443'
  history.replaceState(null, '', `/?remote=${encodeURIComponent(remote)}&session=first&page=rsi`)
  const frame = vi
    .spyOn(frameContext, 'backendFrame')
    .mockReturnValue({ parentOrigin: location.origin, remote })
  const stopRouting = bindHomeRouting()
  const stopBridge = installBackendFrameBridge({
    initialize: async () => ({ capabilities: {} }),
    on: () => () => {},
    session: { list: async () => ({ items: [] }), activity: async () => ({ items: [] }) },
  } as unknown as Client)
  try {
    const before = history.length
    window.dispatchEvent(new CustomEvent('agnes:backend-frame-ready'))
    window.dispatchEvent(
      new MessageEvent('message', {
        origin: location.origin,
        source: window.parent,
        data: {
          type: 'agh.backend.command/v1',
          commandId: crypto.randomUUID(),
          kind: 'session',
          sessionId: 'second',
        },
      }),
    )
    expect(history.length).toBe(before)
    expect(homeNavigation.getSnapshot()).toBeUndefined()
    const params = new URLSearchParams(location.search)
    expect(params.get('session')).toBe('second')
    expect(params.get('remote')).toBe(remote)
    expect(params.get('page')).toBeNull()
  } finally {
    stopBridge()
    stopRouting()
    frame.mockRestore()
  }
})

it.each([undefined, 'http://cloud.test:8443'])(
  'returns from every sidebar page to a session through the backend bridge (remote=%s)',
  (remote) => {
    const url = new URL('/?session=current&workspaceId=w', location.origin)
    if (remote) url.searchParams.set('remote', remote)
    history.replaceState(null, '', url)
    const frame = vi
      .spyOn(frameContext, 'backendFrame')
      .mockReturnValue(remote ? { parentOrigin: location.origin, remote } : undefined)
    const stopRouting = bindHomeRouting()
    const client = {
      initialize: async () => ({ capabilities: {} }),
      on: () => () => {},
      session: { list: async () => ({ items: [] }), activity: async () => ({ items: [] }) },
    } as unknown as Client
    const stopBridge = installBackendFrameBridge(client)
    try {
      window.dispatchEvent(new CustomEvent('agnes:backend-frame-ready'))
      for (const page of ['plugins', 'agents', 'automation', 'mhs', 'fixture#overview']) {
        const sessionId = page === 'agents' ? 'another' : 'current'
        if (page.includes('#')) homeNavigation.openRef(page, { tab: 'details' })
        else homeNavigation.open(page, { tab: 'details' })
        expect(homeNavigation.getSnapshot()).toBeDefined()
        if (remote) {
          window.dispatchEvent(
            new MessageEvent('message', {
              origin: location.origin,
              source: window.parent,
              data: {
                type: 'agh.backend.command/v1',
                commandId: crypto.randomUUID(),
                kind: 'session',
                sessionId,
              },
            }),
          )
        } else {
          executeLocalBackendCommand({ kind: 'session', sessionId })
        }
        expect(homeNavigation.getSnapshot()).toBeUndefined()
        const params = new URLSearchParams(location.search)
        expect(params.get('session')).toBe(sessionId)
        expect(params.get('workspaceId')).toBe('w')
        expect(params.get('remote')).toBe(remote ?? null)
        for (const key of ['page', 'pagePackage', 'tab']) expect(params.has(key)).toBe(false)
      }
    } finally {
      stopBridge()
      stopRouting()
      frame.mockRestore()
    }
  },
)

it('keeps the home selection during settings history traversal and restores a changed Skills scope', () => {
  const first = 'a'.repeat(64)
  const second = 'b'.repeat(64)
  const route = `/?page=plugins&tab=skills&workspaceId=${first}`
  history.replaceState(null, '', route)
  const stop = bindHomeRouting()
  try {
    const skills = homeNavigation.getSnapshot()
    expect(skills).toEqual({ id: 'plugins', selection: { tab: 'skills' } })
    history.replaceState(null, '', `${route}&settings=diagnostics/isolation`)
    window.dispatchEvent(new PopStateEvent('popstate'))
    expect(homeNavigation.getSnapshot()).toBe(skills)

    history.replaceState(null, '', route.replace(first, second))
    window.dispatchEvent(new PopStateEvent('popstate'))
    expect(homeNavigation.getSnapshot()).toEqual(skills)
    expect(homeNavigation.getSnapshot()).not.toBe(skills)
  } finally {
    stop()
  }
})

it('restores page history and drops the Skills workspace when leaving its scope', () => {
  const workspaceId = 'a'.repeat(64)
  const skills = `/?page=plugins&tab=skills&session=s&workspaceId=${workspaceId}`
  history.replaceState({ scope: 1 }, '', skills)
  const stop = bindHomeRouting()
  try {
    expect(homeNavigation.getSnapshot()).toEqual({ id: 'plugins', selection: { tab: 'skills' } })
    const count = history.length
    homeNavigation.open('plugins', { tab: 'mcp' })
    expect(history.length).toBe(count + 1)
    expect(location.search).toBe('?page=plugins&tab=mcp&session=s')
    homeNavigation.open('plugins', { tab: 'mcp' })
    expect(history.length).toBe(count + 1)
    // Model the browser's URL change before it dispatches popstate.
    history.replaceState(null, '', skills)
    window.dispatchEvent(new PopStateEvent('popstate'))
    expect(homeNavigation.getSnapshot()).toEqual({ id: 'plugins', selection: { tab: 'skills' } })
    expect(history.length).toBe(count + 1)
    expect(new URLSearchParams(location.search).get('workspaceId')).toBe(workspaceId)
    history.replaceState(null, '', `/?session=s&workspaceId=${workspaceId}`)
    window.dispatchEvent(new PopStateEvent('popstate'))
    expect(homeNavigation.getSnapshot()).toBeUndefined()
    expect(history.length).toBe(count + 1)
    homeNavigation.open('plugins', { tab: 'skills' })
    expect(location.search).toBe('?session=s&page=plugins&tab=skills')
    homeNavigation.openRef('a#overview', { tab: 'work' })
    expect(new URL(location.href).searchParams.get('pagePackage')).toBe('a')
    window.dispatchEvent(new PopStateEvent('popstate'))
    expect(homeNavigation.getSnapshot()).toEqual({
      id: 'overview',
      pageRef: 'a#overview',
      selection: { tab: 'work' },
    })
    homeNavigation.open('overview')
    expect(new URL(location.href).searchParams.get('pagePackage')).toBeNull()
    history.replaceState(null, '', '/?page=third-party')
    window.dispatchEvent(new PopStateEvent('popstate'))
    expect(homeNavigation.getSnapshot()).toEqual({ id: 'third-party' })
  } finally {
    stop()
  }
  history.replaceState(null, '', '/?page=agents')
  window.dispatchEvent(new PopStateEvent('popstate'))
  expect(homeNavigation.getSnapshot()).toEqual({ id: 'third-party' })
})

it.each([
  ['a draft', 'new=1', true],
  ['a session starting a new draft', 'new=1&session=s', false],
] as const)('leaves Skills from %s with the right workspace', (_entry, selection, keepsWorkspace) => {
  const workspaceId = 'a'.repeat(64)
  history.replaceState(null, '', `/?${selection}&workspaceId=${workspaceId}&page=plugins&tab=skills`)
  const stop = bindHomeRouting()
  try {
    homeNavigation.open('rsi')
    expect(new URLSearchParams(location.search).get('workspaceId')).toBe(keepsWorkspace ? workspaceId : null)
  } finally {
    stop()
  }
})

it.each(['business-agents', 'business-agent', 'agent-fde', 'fde'])(
  'redirects legacy page %s without losing deep-link context',
  (page) => {
    history.replaceState({ scope: 1 }, '', `/?page=${page}&tab=all&view=agent-acme&session=s`)
    const count = history.length
    const stop = bindHomeRouting()
    try {
      expect(homeNavigation.getSnapshot()).toEqual({ id: 'agents', selection: { tab: 'all' } })
      expect(new URLSearchParams(location.search).get('page')).toBe('agents')
      expect(new URLSearchParams(location.search).get('session')).toBe('s')
      expect(new URLSearchParams(location.search).get('view')).toBe('agent-acme')
      expect(history.length).toBe(count)
      // Qualified plugin pages keep their name and owner, even when the name was a builtin alias.
      history.replaceState(null, '', `/?page=${page}&pagePackage=acme/console&tab=details`)
      window.dispatchEvent(new PopStateEvent('popstate'))
      expect(homeNavigation.getSnapshot()).toEqual({
        id: page,
        pageRef: `acme/console#${page}`,
        selection: { tab: 'details' },
      })
      expect(new URLSearchParams(location.search).get('page')).toBe(page)
    } finally {
      stop()
    }
  },
)

it('replaces the selected registration lifetime on batched plugin reload, and unmounts on removal', async () => {
  const { Context } = await import('@agnes/cordis')
  const { homeEntries, LocaleService } = await import('@agnes/web-client')
  const { createDocumentLocaleSource } = await import('@agnes/web-ui')
  const { act, createElement, useState } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { HomePageHost } = await import('../src/pages/host.js')
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  const ctx = new Context()
  const locale = new LocaleService(ctx, 'en')
  const source = createDocumentLocaleSource({})
  const host = document.createElement('main')
  document.body.append(host)
  const root = createRoot(host)
  function Page() {
    const [count, setCount] = useState(0)
    return createElement('button', { onClick: () => setCount(count + 1) }, String(count))
  }
  const entry = { id: 'test.reload', order: 1, icon: 'plug', titleKey: 'test', component: Page }
  let remove = homeEntries.register(entry)
  let active: string | undefined
  try {
    homeNavigation.open(entry.id)
    await act(async () =>
      root.render(
        createElement(HomePageHost, {
          locale,
          source: source.source,
          data: {
            call: async () => {
              throw new Error('unused')
            },
            sessionId: () => undefined,
            openSettings: () => undefined,
            startDraft: () => undefined,
          },
          onActive: (id) => {
            active = id
          },
        }),
      ),
    )
    await act(async () => host.querySelector('button')?.click())
    expect(host.textContent).toBe('1')
    await act(async () => {
      remove()
      remove = homeEntries.register(entry)
    })
    expect(host.textContent).toBe('0')
    expect(active).toBe(entry.id)
    await act(async () => remove())
    expect(host.textContent).toBe('')
    expect(active).toBeUndefined()
  } finally {
    await act(async () => {
      remove()
      root.unmount()
    })
    source.dispose()
    await ctx.fiber.dispose()
    host.remove()
  }
})

it('a plugin home page cannot call owner input methods through HomePageData.call', async () => {
  const { Context } = await import('@agnes/cordis')
  const { homeEntries, LocaleService } = await import('@agnes/web-client')
  const { createDocumentLocaleSource } = await import('@agnes/web-ui')
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { HomePageHost } = await import('../src/pages/host.js')
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  const ctx = new Context()
  const locale = new LocaleService(ctx, 'en')
  const source = createDocumentLocaleSource({})
  const host = document.createElement('main')
  document.body.append(host)
  const root = createRoot(host)
  const sent: string[] = []
  const send = async <T>(method: string): Promise<T> => {
    sent.push(method)
    return { ok: true } as T
  }
  const outcomes: unknown[] = []
  function PluginPage({ context }: { context: import('@agnes/web-client').UiExtensionContext }) {
    const data = context.data as import('../src/pages/host.js').HomePageData
    if (!outcomes.length)
      for (const call of [data.call, data.channelCall])
        for (const method of [
          '_agnes/v1/managedInput.count',
          '_agnes/v1/managedInput.decide',
          '_agnes/v1/session.list',
        ])
          outcomes.push(
            call?.(method, {}).then(
              () => 'sent',
              (error: { data?: { code?: string } }) => error.data?.code,
            ),
          )
    return null
  }
  const remove = homeEntries.registerOwned('@example/plugin', {
    id: 'example.page',
    order: 1,
    icon: 'plug',
    titleKey: 'example',
    component: PluginPage,
  })
  try {
    homeNavigation.openRef('@example/plugin#example.page')
    await act(async () =>
      root.render(
        createElement(HomePageHost, {
          locale,
          source: source.source,
          data: {
            call: send,
            channelCall: send,
            sessionId: () => undefined,
            openSettings: () => undefined,
            startDraft: () => undefined,
          },
          onActive: () => undefined,
        }),
      ),
    )
    expect(await Promise.all(outcomes)).toEqual([
      'CAPABILITY_DENIED',
      'CAPABILITY_DENIED',
      'sent',
      'CAPABILITY_DENIED',
      'CAPABILITY_DENIED',
      'sent',
    ])
    expect(sent).toEqual(['_agnes/v1/session.list', '_agnes/v1/session.list'])
  } finally {
    await act(async () => {
      remove()
      root.unmount()
    })
    source.dispose()
    await ctx.fiber.dispose()
    host.remove()
  }
})

it('preserves full plugin selection in history.state without leaking ?kind=, supports same-page card switches, and keeps cold deep links intact', async () => {
  const { Context } = await import('@agnes/cordis')
  const { homeEntries, LocaleService } = await import('@agnes/web-client')
  const { createDocumentLocaleSource } = await import('@agnes/web-ui')
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { HomePageHost } = await import('../src/pages/host.js')
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

  history.replaceState(null, '', '/?session=s1')
  const stopRouting = bindHomeRouting()
  const ctx = new Context()
  const locale = new LocaleService(ctx, 'en')
  const source = createDocumentLocaleSource({})
  const host = document.body.appendChild(document.createElement('main'))
  const root = createRoot(host)
  const receivedSelections: unknown[] = []
  function TasksPage({ context }: { context: import('@agnes/web-client').UiExtensionContext }) {
    receivedSelections.push(context.selection)
    return createElement(
      'div',
      { 'data-testid': 'plugin-selection' },
      JSON.stringify(context.selection ?? null),
    )
  }
  const remove = homeEntries.registerAdditive(
    '@acme/workbench',
    { id: 'tasks', order: 1, icon: 'activity', titleKey: 'tasks', component: TasksPage },
    { approvedAt: '2026-01-01T00:00:00.000Z', owner: '@acme/workbench', index: 0 },
    () => {},
  )
  try {
    await act(async () =>
      root.render(
        createElement(HomePageHost, {
          locale,
          source: source.source,
          data: {
            call: async <T = unknown>() => ({}) as T,
            sessionId: () => 's1',
            openSettings: () => undefined,
            startDraft: () => undefined,
          },
          onActive: () => undefined,
        }),
      ),
    )

    const initialLength = history.length
    const firstSelection = { kind: 'training', projectId: 'p1', taskId: 'j42' }
    await act(async () => {
      homeNavigation.openRef('@acme/workbench#tasks', firstSelection)
    })
    const params = new URLSearchParams(location.search)
    expect(params.get('session')).toBe('s1')
    expect(params.get('page')).toBe('tasks')
    expect(params.get('pagePackage')).toBe('@acme/workbench')
    expect(params.get('kind')).toBeNull()
    expect(history.length).toBe(initialLength + 1)
    expect(history.state).toMatchObject({
      aghHomeSelection: { pageRef: '@acme/workbench#tasks', selection: firstSelection },
    })
    expect(receivedSelections.at(-1)).toEqual(firstSelection)

    const secondSelection = { kind: 'training', projectId: 'p1', taskId: 'j99' }
    await act(async () => {
      homeNavigation.openRef('@acme/workbench#tasks', secondSelection)
    })
    expect(history.length).toBe(initialLength + 1)
    expect(new URLSearchParams(location.search).get('kind')).toBeNull()
    expect(history.state).toMatchObject({
      aghHomeSelection: { pageRef: '@acme/workbench#tasks', selection: secondSelection },
    })
    expect(receivedSelections.at(-1)).toEqual(secondSelection)

    await act(async () => {
      window.dispatchEvent(new PopStateEvent('popstate', { state: history.state }))
    })
    expect(homeNavigation.getSnapshot()).toEqual({
      id: 'tasks',
      pageRef: '@acme/workbench#tasks',
      selection: secondSelection,
    })

    await act(async () => {
      homeNavigation.close()
    })
    const closedParams = new URLSearchParams(location.search)
    expect(closedParams.get('session')).toBe('s1')
    expect(closedParams.get('page')).toBeNull()
    expect(closedParams.get('pagePackage')).toBeNull()
    expect((history.state as Record<string, unknown> | null)?.aghHomeSelection).toBeUndefined()

    history.replaceState(null, '', '/?page=tasks&pagePackage=%40acme%2Fworkbench&tab=runs&segment=active')
    await act(async () => {
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(homeNavigation.getSnapshot()).toEqual({
      id: 'tasks',
      pageRef: '@acme/workbench#tasks',
      selection: { tab: 'runs', segment: 'active' },
    })

    await act(async () => {
      homeNavigation.open('plugins', { tab: 'all', kind: 'mcp' })
    })
    expect(new URLSearchParams(location.search).get('kind')).toBe('mcp')
  } finally {
    await act(async () => {
      remove()
      root.unmount()
    })
    stopRouting()
    source.dispose()
    await ctx.fiber.dispose()
    host.remove()
  }
})

it('preserves aghHomeSelection across session-controller and local-workbench-bus replaceState calls', () => {
  history.replaceState(null, '', '/?session=s1')
  let cloudActive = false
  const uninstallHistory = installWorkbenchHistory({
    suspending: () => false,
    diagnosticsCloud: () => false,
    cloudActive: () => cloudActive,
    localRoute: { current: '/?session=s1' },
    coalesceNextPush: { current: false },
    onCloudDiagnostics: () => {},
  })
  const stopRouting = bindHomeRouting()
  try {
    const selection = { kind: 'training', projectId: 'p1', taskId: 'j42' }
    homeNavigation.openRef('@acme/workbench#tasks', selection)
    expect(history.state).toMatchObject({
      aghHomeSelection: { pageRef: '@acme/workbench#tasks', selection },
    })

    history.replaceState(history.state, '', '/?session=s2&page=tasks&pagePackage=%40acme%2Fworkbench')
    expect(history.state).toMatchObject({
      aghHomeSelection: { pageRef: '@acme/workbench#tasks', selection },
      aghLocalRoute: '/?session=s2&page=tasks&pagePackage=%40acme%2Fworkbench',
    })

    history.replaceState(null, '', '/?session=s3&page=tasks&pagePackage=%40acme%2Fworkbench')
    expect(history.state).toMatchObject({
      aghHomeSelection: { pageRef: '@acme/workbench#tasks', selection },
    })

    cloudActive = true
    const updated = { kind: 'training', projectId: 'p1', taskId: 'j100' }
    homeNavigation.openRef('@acme/workbench#tasks', updated)
    expect(history.state).toMatchObject({
      aghHomeSelection: { pageRef: '@acme/workbench#tasks', selection: updated },
    })

    cloudActive = false
    const withCustomSegmentA = { segment: 'training', taskId: 'j1' }
    const withCustomSegmentB = { segment: 'training', taskId: 'j2' }
    homeNavigation.openRef('@acme/workbench#tasks', withCustomSegmentA)
    const lengthAfterFirst = history.length
    expect(new URLSearchParams(location.search).get('segment')).toBeNull()
    homeNavigation.openRef('@acme/workbench#tasks', withCustomSegmentB)
    expect(history.length).toBe(lengthAfterFirst)
    expect(history.state).toMatchObject({
      aghHomeSelection: { pageRef: '@acme/workbench#tasks', selection: withCustomSegmentB },
    })

    homeNavigation.close()
    expect((history.state as Record<string, unknown> | null)?.aghHomeSelection).toBeUndefined()
  } finally {
    stopRouting()
    uninstallHistory()
  }
})

it('retains the desktop MHS iframe across home switches until a reload is needed', async () => {
  const { Context } = await import('@agnes/cordis')
  const { LocaleService } = await import('@agnes/web-client')
  const { createDocumentLocaleSource } = await import('@agnes/web-ui')
  const { waitFor } = await import('@testing-library/dom')
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { registerBuiltinHomeEntries } = await import('../src/pages/entries.js')
  const { HomePageHost } = await import('../src/pages/host.js')
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  const ctx = new Context()
  const locale = new LocaleService(ctx, 'en')
  const source = createDocumentLocaleSource({})
  const host = document.createElement('main')
  document.body.append(host)
  const root = createRoot(host)
  let unregister = registerBuiltinHomeEntries()
  const getIframe = () => host.querySelector('[data-testid="mhs-embed-frame"]')
  const settings = (window as unknown as { happyDOM: { settings: { fetch: { interceptor: unknown } } } })
    .happyDOM.settings
  const previousInterceptor = settings.fetch.interceptor
  settings.fetch.interceptor = {
    beforeAsyncRequest: async () => new Response('<!doctype html><title>MHS fixture</title>'),
  }
  document.documentElement.setAttribute('data-agh-desktop-chrome', 'mac')
  try {
    homeNavigation.open('mhs')
    await act(async () =>
      root.render(
        createElement(HomePageHost, {
          locale,
          source: source.source,
          data: {
            call: async () => {
              throw new Error('unused')
            },
            sessionId: () => undefined,
            openSettings: () => undefined,
            startDraft: () => undefined,
          },
          onActive: () => undefined,
        }),
      ),
    )
    const original = await waitFor(() => {
      const frame = getIframe()
      if (!frame) throw new Error('MHS iframe missing')
      return frame
    })
    await act(async () => homeNavigation.close())
    expect(getIframe()).toBe(original)
    expect(original.closest('[hidden]')).not.toBeNull()

    await act(async () => homeNavigation.open('mhs'))
    expect(getIframe()).toBe(original)
    expect(original.closest('[hidden]')).toBeNull()

    await act(async () => homeNavigation.open('mhs'))
    expect(getIframe()).toBe(original)

    await act(async () => homeNavigation.close())
    await act(async () => {
      window.dispatchEvent(new Event('offline'))
      window.dispatchEvent(new Event('online'))
    })
    expect(getIframe()).toBe(original)

    await act(async () => homeNavigation.open('mhs'))
    const reconnected = getIframe()
    expect(reconnected).not.toBeNull()
    expect(reconnected).not.toBe(original)

    await act(async () => {
      unregister()
      unregister = registerBuiltinHomeEntries()
    })
    expect(getIframe()).not.toBeNull()
    expect(getIframe()).not.toBe(reconnected)

    await act(async () => unregister())
    expect(getIframe()).toBeNull()
  } finally {
    await act(async () => {
      root.unmount()
      unregister()
    })
    document.documentElement.removeAttribute('data-agh-desktop-chrome')
    settings.fetch.interceptor = previousInterceptor
    source.dispose()
    await ctx.fiber.dispose()
    host.remove()
  }
})
