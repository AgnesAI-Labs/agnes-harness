/** @vitest-environment happy-dom */

import { Context } from '@agnes/cordis'
import type { PageSessionMeta, WorkspaceEntry } from '@agnes/protocol'
import { SlotRegistry } from '@agnes/web-client'
import { mountRegion } from '@agnes/web-ui'
import type { ReactElement } from 'react'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import {
  type ChannelCaller,
  registerChannelCaller,
  resetChannelBindingsRuntime,
} from '../src/channels/draft-channel-state.js'
import { SessionNavigation } from '../src/navigation.js'
import { bindNavigationHistory } from '../src/navigation-history.js'
import {
  SESSION_SEARCH_EVENT,
  SessionListLabel,
  SessionListTools,
  SessionSearchButton,
} from '../src/regions/session-tools.js'
import { mountSidebarRegion } from '../src/regions/sidebar.js'
import { type SessionInventoryApi, sessionInventory } from '../src/session-inventory.js'
import { resetCollapsedGroups, resetExpandedGroups } from '../src/sidebar-collapse.js'
import { sidebarGrouping } from '../src/sidebar-grouping.js'
import { groupInventoryRows, sortSessionsByActivity } from '../src/sidebar-groups.js'
import { sidebarOrder } from '../src/sidebar-order.js'
import { relativeTime } from '../src/sidebar-rendering.js'
import { zhLocaleService, zhT } from './helpers/locale.js'

type Row = PageSessionMeta['items'][number]

const cleanups: (() => void)[] = []

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  document.body.replaceChildren()
  sessionInventory.reset()
  resetChannelBindingsRuntime()
  sidebarGrouping.reset()
  resetCollapsedGroups()
  resetExpandedGroups()
  sidebarOrder.reset()
  vi.restoreAllMocks()
})

function mount(element: ReactElement): HTMLElement {
  const host = document.createElement('div')
  document.body.append(host)
  cleanups.push(mountRegion(host, element))
  return host
}

const row = (id: string, overrides: Partial<Row> = {}): Row =>
  ({
    sessionId: id,
    title: `会话 ${id}`,
    cwd: '/workspace',
    archived: false,
    createdAt: '2026-10-01T00:00:00.000Z',
    lastSeq: 1,
    generation: 1,
    preset: 'code',
    ...overrides,
  }) as Row

const workspace = (path: string, name: string): WorkspaceEntry => ({
  path,
  name,
  lastUsedAt: null,
  sessionCount: 1,
  available: true,
})

function options(
  sessions: readonly Row[],
  workspaces: readonly WorkspaceEntry[],
  extra: Record<string, unknown> = {},
) {
  return {
    sessions: [...sessions],
    workspaces,
    labels: new Map<string, string>(),
    disabled: false,
    newDisabled: false,
    newSession: vi.fn(),
    open: vi.fn(),
    ...extra,
  }
}

function deferredPage() {
  type Page = Awaited<ReturnType<SessionInventoryApi['list']>>
  let resolve!: (page: Page) => void
  const promise = new Promise<Page>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function bind(items: readonly Row[], next?: string) {
  const list = vi
    .fn<SessionInventoryApi['list']>()
    .mockResolvedValueOnce({ items: [...items], ...(next ? { next } : {}) })
  const restore = vi.fn().mockResolvedValue(undefined)
  const changed = vi.fn().mockResolvedValue(undefined)
  sessionInventory.bind({ list, restore, changed, error: vi.fn() })
  return { list, restore, changed }
}

/** React tracks the DOM value, so write it through the native setter before announcing the change. */
const type = (input: HTMLInputElement, value: string) => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

const labelled = (host: HTMLElement, name: string): HTMLButtonElement => {
  const button = [...host.querySelectorAll('button')].find((entry) => entry.textContent === name)
  if (!button) throw new Error(`no button named ${name}`)
  return button
}

describe('sidebar heading', () => {
  it('names the heading 项目 and keeps only the view menu in it; search is its own field', () => {
    const host = mount(
      <div className="sidebar-section-heading">
        <p className="section-label">
          <SessionListLabel t={zhT} />
        </p>
        <SessionListTools t={zhT} />
      </div>,
    )
    expect(host.querySelector('.section-label')?.textContent).toBe('项目')
    const controls = [...host.querySelectorAll('button')].map((button) => button.id)
    expect(controls).toEqual(['session-view'])
    // 归档没有单独的快捷按钮：筛选只从视图菜单进入。
    expect(host.querySelector('#session-archive')).toBeNull()
  })

  it('offers two groups of choices and marks the current ones', async () => {
    const host = mount(<SessionListTools t={zhT} />)
    host.querySelector<HTMLButtonElement>('#session-view')?.click()
    const items = await vi.waitFor(() => {
      const found = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      if (!found.length) throw new Error('the view menu has not opened yet')
      return found
    })
    expect([...document.querySelectorAll('.agh-menu-group-label')].map((node) => node.textContent)).toEqual([
      '分组方式',
      '筛选会话',
      '顺序',
    ])
    expect(items.map((item) => item.textContent)).toEqual([
      '按工作区',
      '单列表',
      '隐藏已归档',
      '全部对话（显示已归档）',
      '仅显示已归档',
      '重置顺序',
    ])
    expect(items[0]?.getAttribute('data-checked')).toBe('true')
    expect(items[0]?.getAttribute('aria-label')).toBe('按工作区, 已选中')
    expect(items[2]?.getAttribute('data-checked')).toBe('true')
    expect(items[1]?.getAttribute('data-checked')).toBeNull()

    items[1]?.click()
    await vi.waitFor(() => expect(sidebarGrouping.getSnapshot()).toBe('list'))
    await vi.waitFor(() =>
      expect(host.querySelector('#session-view')?.getAttribute('aria-expanded')).toBe('false'),
    )
  })

  it('opens the search palette from the full-width search field', () => {
    const host = mount(<SessionSearchButton t={zhT} />)
    const opened = vi.fn()
    host.addEventListener(SESSION_SEARCH_EVENT, opened)
    const search = host.querySelector<HTMLButtonElement>('.sidebar-search #session-search')
    expect(search?.getAttribute('aria-label')).toBe('搜索会话')
    expect(search?.getAttribute('aria-keyshortcuts')).toBe('Meta+K Control+K')
    expect(search?.querySelector('.sidebar-search-label')?.textContent).toBe('搜索会话')
    expect(search?.querySelectorAll('kbd .agh-kbd-key').length).toBe(2)
    search?.click()
    expect(opened).toHaveBeenCalledOnce()
  })

  it('resets the saved project order from the view menu', async () => {
    sidebarOrder.moveWorkspace(['/alpha', '/beta'], '/beta', '/alpha', 'before')
    const host = mount(<SessionListTools t={zhT} />)
    host.querySelector<HTMLButtonElement>('#session-view')?.click()
    const reset = await vi.waitFor(() => {
      const found = document.querySelector<HTMLElement>('[data-testid="session-view-order-reset"]')
      if (!found) throw new Error('the order reset item has not rendered yet')
      return found
    })
    reset.click()
    expect(sidebarOrder.getSnapshot().workspaces).toEqual([])
    expect(localStorage.getItem('agnes.sidebar.workspace-order.v1')).toBeNull()
  })

  it('enters and leaves the archived filter from the menu', async () => {
    const host = mount(<SessionListTools t={zhT} />)
    const choose = async (testId: string) => {
      host.querySelector<HTMLButtonElement>('#session-view')?.click()
      const item = await vi.waitFor(() => {
        const found = document.querySelector<HTMLElement>(`[data-testid="${testId}"]`)
        if (!found) throw new Error('the view menu has not opened yet')
        return found
      })
      item.click()
      await vi.waitFor(() =>
        expect(host.querySelector('#session-view')?.getAttribute('aria-expanded')).toBe('false'),
      )
    }
    await choose('session-view-filter-archived')
    await vi.waitFor(() => expect(sessionInventory.getSnapshot().mode).toBe('archived'))
    await choose('session-view-filter-active')
    await vi.waitFor(() => expect(sessionInventory.getSnapshot().mode).toBe('active'))
  })

  it('changes the heading to 会话 for the single list', () => {
    sidebarGrouping.setGrouping('list')
    const host = mount(<SessionListLabel t={zhT} />)
    expect(host.textContent).toBe('会话')
  })

  it('disables the two views an older host cannot serve and says why', async () => {
    // A host port must hand back a stable snapshot and a stable subscribe, or React re-renders forever.
    const snapshot = { filter: 'unarchived' as const, rows: [], status: 'idle' as const, restoring: [] }
    const unsubscribe = () => undefined
    const legacy = {
      getSnapshot: () => snapshot,
      subscribe: () => unsubscribe,
      show: vi.fn(),
      reload: async () => undefined,
      restore: async () => undefined,
    }
    const unbind = bindNavigationHistory(legacy)
    cleanups.push(unbind)
    const host = mount(<SessionListTools t={zhT} />)
    host.querySelector<HTMLButtonElement>('#session-view')?.click()
    const items = await vi.waitFor(() => {
      const found = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      if (!found.length) throw new Error('the view menu has not opened yet')
      return found
    })
    // 「单列表」 needs `setMode`; 「仅显示已归档」 still works through the two-state `show`.
    expect(items[1]?.getAttribute('aria-disabled')).toBe('true')
    expect(items[3]?.getAttribute('aria-disabled')).toBe('true')
    expect(items[4]?.getAttribute('aria-disabled')).not.toBe('true')
    items[4]?.click()
    expect(legacy.show).toHaveBeenCalledWith('archived')
  })
})

describe('session navigation', () => {
  it('keeps the paged projection for the default view and reads nothing extra', async () => {
    const { list } = bind([row('one')])
    const host = mount(
      <SessionNavigation options={options([row('one')], [workspace('/workspace', '主工作区')])} t={zhT} />,
    )
    expect(host.querySelector('.workspace-group')).not.toBeNull()
    expect(host.querySelector('[data-session="one"]')).not.toBeNull()
    expect(host.querySelector('[data-testid="session-inventory"]')).toBeNull()
    expect(list).not.toHaveBeenCalled()
  })

  it('uses the legacy full read and reload retry when only one paging method exists', async () => {
    const idle = { filter: 'archived' as const, rows: [] as Row[], status: 'idle' as const, restoring: [] }
    const failed = { ...idle, status: 'error' as const, error: 'offline' }
    const ensurePage = vi.fn()
    const reload = vi.fn()
    const listeners = new Set<() => void>()
    let snapshot: typeof idle | typeof failed = idle
    const publish = (next: typeof snapshot) => {
      snapshot = next
      for (const listener of listeners) listener()
    }
    let id = 's1'
    cleanups.push(
      bindNavigationHistory({
        getSnapshot: () => snapshot,
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        show: vi.fn(),
        restore: vi.fn(),
        ensurePage,
        reload,
        async ensureLoaded() {
          if (!snapshot.rows.length && snapshot.status === 'idle')
            publish({ ...idle, rows: [row(id, { archived: true })] })
        },
      }),
    )
    const host = mount(<SessionNavigation options={options([], [])} t={zhT} />)
    await vi.waitFor(() => expect(host.querySelector('[data-session="s1"]')).not.toBeNull())
    id = 's2'
    publish({ ...idle })
    await vi.waitFor(() => expect(host.querySelector('[data-session="s2"]')).not.toBeNull())
    expect(ensurePage).not.toHaveBeenCalled()
    publish(failed)
    const retry = await vi.waitFor(() => labelled(host, '重试'))
    retry.click()
    expect(reload).toHaveBeenCalledOnce()
  })

  it('stops scanning active pages when the flat list returns to the host groups', async () => {
    const pending = deferredPage()
    const { list } = bind([row('one')], 'more')
    list.mockReturnValueOnce(pending.promise).mockResolvedValueOnce({ items: [row('two')] })
    sidebarGrouping.setGrouping('list')
    const host = mount(
      <SessionNavigation options={options([row('host')], [workspace('/workspace', '主工作区')])} t={zhT} />,
    )
    const more = await vi.waitFor(() => labelled(host, zhT('nav.loadMore')))
    more.click()
    await vi.waitFor(() => expect(sessionInventory.getSnapshot().status).toBe('loading'))
    sidebarGrouping.setGrouping('workspace')
    await vi.waitFor(() => expect(host.querySelector('[data-session="host"]')).not.toBeNull())
    pending.resolve({ items: [row('hidden', { archived: true })], next: 'stale' })
    await pending.promise
    expect(list.mock.calls.map(([params]) => params.cursor)).toEqual([undefined, 'more'])
    sidebarGrouping.setGrouping('list')
    await vi.waitFor(() => labelled(host, zhT('nav.loadMore')).click())
    await vi.waitFor(() => expect(host.querySelector('[data-session="two"]')).not.toBeNull())
    expect(list.mock.calls.map(([params]) => params.cursor)).toEqual([undefined, 'more', 'more'])
  })

  it('flattens the list, keeps the channel icon before its title, and reads one batch', async () => {
    sidebarGrouping.setGrouping('list')
    const { list } = bind([row('one'), row('two')])
    const provider = { extension: 'fixture/feishu', manifest: { id: 'feishu', displayName: 'Feishu' } }
    const channelCall = async (method: string) => {
      if (method === 'channels.availability') return { providers: [provider] }
      if (method !== 'channels.overview') throw new Error(`unexpected ${method}`)
      return {
        channels: [
          {
            provider,
            instances: [
              {
                bindings: [
                  { sessionId: 'two', sessionTitle: '会话 two', label: 'Feishu peer', state: 'active' },
                ],
              },
            ],
          },
        ],
      }
    }
    cleanups.push(registerChannelCaller(channelCall as ChannelCaller))
    const host = mount(
      <SessionNavigation options={options([row('one')], [workspace('/workspace', '主工作区')])} t={zhT} />,
    )
    await vi.waitFor(() => {
      const icon = host.querySelector('[data-session="two"] [data-testid="session-channel-badge"]')
      expect(icon?.getAttribute('aria-label')).toBe('Feishu')
      expect(icon?.nextElementSibling?.classList.contains('session-title')).toBe(true)
    })
    expect(host.querySelector('[data-testid="session-inventory"]')).not.toBeNull()
    expect(host.querySelector('.workspace-group')).toBeNull()
    expect(host.querySelector('.session-workspace-label')?.textContent).toBe('主工作区')
    expect(list).toHaveBeenCalledTimes(1)
  })

  it('keeps the first batch and keyboard focus while later activity reorders the project', async () => {
    const pending = deferredPage()
    const { list } = bind(
      [
        row('created-later', {
          createdAt: '2026-10-05T00:00:00.000Z',
          lastMessageAt: '2026-10-01T00:00:00.000Z',
        }),
      ],
      'more',
    )
    list.mockReturnValueOnce(pending.promise)
    sessionInventory.setMode('all')
    const host = mount(
      <SessionNavigation options={options([], [workspace('/workspace', '主工作区')])} t={zhT} />,
    )
    await vi.waitFor(() => expect(host.querySelector('[data-session="created-later"]')).not.toBeNull())
    expect(list).toHaveBeenCalledOnce()
    const more = labelled(host, zhT('nav.loadMore'))
    more.focus()
    more.click()
    await vi.waitFor(() => expect(host.querySelector('[aria-busy="true"]')).not.toBeNull())
    expect(host.querySelector('[data-session="created-later"]')).not.toBeNull()
    expect(document.activeElement).toBe(more)
    pending.resolve({ items: [row('active-later', { lastMessageAt: '2026-10-09T00:00:00.000Z' })] })
    await vi.waitFor(() => expect(host.querySelector('[data-session="active-later"]')).not.toBeNull())
    expect(host.contains(document.activeElement)).toBe(true)
    expect(host.textContent).not.toContain(zhT('nav.loadMore'))
    expect(
      [...host.querySelectorAll<HTMLElement>('.workspace-group [data-session]')].map(
        (node) => node.dataset.session,
      ),
    ).toEqual(['active-later', 'created-later'])
  })

  it('groups pinned, temporary and channel chats in the full-list view', async () => {
    const chats: WorkspaceEntry = { ...workspace('/chats', 'chats'), kind: 'chats' }
    const provider = { extension: 'fixture/feishu', manifest: { id: 'feishu', displayName: 'Feishu' } }
    const channelCall = async (method: string) => {
      if (method === 'channels.availability') return { providers: [provider] }
      if (method !== 'channels.overview') throw new Error(`unexpected ${method}`)
      return {
        channels: [
          {
            provider,
            instances: [
              {
                bindings: [
                  {
                    sessionId: 'channel',
                    sessionTitle: '会话 channel',
                    label: 'Feishu peer',
                    state: 'active',
                  },
                ],
              },
            ],
          },
        ],
      }
    }
    cleanups.push(registerChannelCaller(channelCall as ChannelCaller))
    sessionInventory.setMode('all')
    bind([
      row('pinned', { cwd: '/workspace', pinnedAt: '2026-10-02T00:00:00.000Z' }),
      row('chat', { cwd: '/chats' }),
      row('channel', { cwd: '/chats' }),
      row('archived', { cwd: '/workspace', archived: true }),
      row('one', { cwd: '/workspace' }),
    ])
    const input = options([], [workspace('/workspace', '主工作区'), chats])
    const leading = mount(<SessionNavigation leading options={input} t={zhT} />)
    const main = mount(<SessionNavigation options={input} t={zhT} />)
    await vi.waitFor(() =>
      expect(main.querySelector('[data-section="channel-chats"] [data-session="channel"]')).not.toBeNull(),
    )
    expect(main.querySelector('[data-section="chats"] [data-session="chat"]')).not.toBeNull()
    expect(main.querySelectorAll('[data-session="channel"]')).toHaveLength(1)
    // 分组视图的前置槽位不再渲染第二份列表。
    expect(leading.innerHTML).toBe('')
    expect(main.querySelector('[data-testid="session-inventory"]')).not.toBeNull()
    const sections = [...main.querySelectorAll<HTMLElement>('.sidebar-section')]
    expect(sections.map((section) => section.dataset.section)).toEqual([
      'pinned',
      'workspaces',
      'chats',
      'channel-chats',
    ])
    expect(
      [...main.querySelectorAll('.sidebar-section > .workspace-heading-row .workspace-name')].map(
        (node) => node.textContent,
      ),
    ).toEqual(['置顶', '项目', '临时会话', '渠道会话'])
    expect(
      [...main.querySelectorAll('.workspace-group .workspace-name')].map((node) => node.textContent),
    ).toEqual(['主工作区'])
    // 每个会话只出现一次，置顶与临时会话没有混进工作区分区。
    const projects = main.querySelector('[data-section="workspaces"]') as HTMLElement
    expect(projects.querySelector('[data-session="pinned"]')).toBeNull()
    expect(projects.querySelector('[data-session="chat"]')).toBeNull()
    expect(projects.querySelector('[data-session="one"]')).not.toBeNull()

    sessionInventory.setMode('archived')
    await vi.waitFor(() => expect(main.querySelector('[data-section="channel-chats"]')).toBeNull())
    expect(main.querySelector('[data-session="archived"]')).not.toBeNull()
  })

  it.each(['end', 'more', 'moved'])(
    'loads one batch per scroll and preserves focus after retry: %s',
    async (focus) => {
      const pending = deferredPage()
      const { list } = bind([row('one')], 'second')
      list
        .mockResolvedValueOnce({ items: [row('two')], next: 'third' })
        .mockRejectedValueOnce(new Error(''))
        .mockReturnValueOnce(pending.promise)
      sessionInventory.setMode('all')
      const host = mount(
        <nav id="sessions">
          <SessionNavigation options={options([], [workspace('/workspace', '主工作区')])} t={zhT} />
        </nav>,
      )
      const nav = host.querySelector('nav') as HTMLElement
      let height = 200
      Object.defineProperties(nav, { clientHeight: { value: 200 }, scrollHeight: { get: () => height } })
      const scroll = (top: number) => {
        nav.scrollTop = top
        nav.dispatchEvent(new Event('scroll'))
      }
      await vi.waitFor(() => labelled(host, zhT('nav.loadMore')))
      scroll(0)
      height = 1000
      scroll(100)
      expect(list).toHaveBeenCalledOnce()
      scroll(760)
      await vi.waitFor(() => expect(host.querySelector('[data-session="two"]')).not.toBeNull())
      scroll(760)
      scroll(750)
      expect(list).toHaveBeenCalledTimes(2)
      const more = labelled(host, zhT('nav.loadMore'))
      more.focus()
      more.click()
      const retry = await vi.waitFor(() => labelled(host, '重试'))
      expect(document.activeElement).toBe(retry)
      expect(host.querySelector('[role="alert"]')).not.toBeNull()
      const session = host.querySelector<HTMLButtonElement>('[data-session="two"]')
      expect(session).not.toBeNull()
      scroll(790)
      scroll(800)
      expect(list).toHaveBeenCalledTimes(3)
      retry.click()
      await vi.waitFor(() => expect(host.querySelector('[aria-busy="true"]')).not.toBeNull())
      if (focus === 'moved') session?.focus()
      pending.resolve({ items: [row('three')], ...(focus === 'end' ? {} : { next: 'fourth' }) })
      await vi.waitFor(() => expect(host.querySelector('[data-session="three"]')).not.toBeNull())
      if (focus === 'moved') expect(document.activeElement).toBe(session)
      else if (focus === 'more') expect(document.activeElement).toBe(labelled(host, zhT('nav.loadMore')))
      else expect(document.activeElement).toBe(host.querySelector('.sidebar-inventory'))
      expect(list.mock.calls.map(([params]) => params.cursor)).toEqual([
        undefined,
        'second',
        'third',
        'third',
      ])
    },
  )

  it('keeps pinned and chats rows above the flat list without a second reader', async () => {
    sidebarGrouping.setGrouping('list')
    const chats: WorkspaceEntry = { ...workspace('/chats', 'chats'), kind: 'chats' }
    const { list } = bind(
      [
        row('pinned', { cwd: '/workspace', pinnedAt: '2026-10-02T00:00:00.000Z' }),
        row('chat', { cwd: '/chats' }),
        row('one', { cwd: '/workspace' }),
      ],
      'later',
    )
    const input = options([], [workspace('/workspace', '主工作区'), chats])
    const leading = mount(<SessionNavigation leading options={input} t={zhT} />)
    expect(list).not.toHaveBeenCalled()
    const main = mount(<SessionNavigation options={input} t={zhT} />)
    await vi.waitFor(() => expect(leading.querySelector('[data-session="chat"]')).not.toBeNull())
    expect(list).toHaveBeenCalledOnce()
    expect(leading.textContent).not.toContain(zhT('nav.loadMore'))
    expect(main.textContent).toContain(zhT('nav.loadMore'))
    const ids = (host: HTMLElement) =>
      [...host.querySelectorAll<HTMLElement>('[data-session]')].map((node) => node.dataset.session)
    expect(ids(leading)).toEqual(['pinned', 'chat'])
    expect(ids(main)).toEqual(['one'])
    expect(main.querySelector('[data-testid="session-inventory"]')).not.toBeNull()
  })

  it('marks the managed chats workspace as its own group kind', () => {
    const groups = groupInventoryRows(
      [row('chat', { cwd: '/chats' })],
      [{ ...workspace('/chats', 'chats'), kind: 'chats' }, workspace('/workspace', '主工作区')],
    )
    expect(groups.map((group) => group.kind)).toEqual(['chats'])
  })

  it('marks archived rows in 全部对话 but still opens and restores them', async () => {
    const open = vi.fn()
    const { restore } = bind([row('one'), row('old', { archived: true })])
    sessionInventory.setMode('all')
    const host = mount(
      <SessionNavigation options={options([], [workspace('/workspace', '主工作区')], { open })} t={zhT} />,
    )
    const archived = await vi.waitFor(() => {
      const found = host.querySelector<HTMLElement>('[data-session="old"]')
      if (!found) throw new Error('the archived row has not rendered yet')
      return found
    })
    expect(archived.closest('.session-row')?.getAttribute('data-archived')).toBe('true')
    // 归档行仍可打开：置灰只表达状态，不拦截操作。
    archived.click()
    expect(open).toHaveBeenCalledWith('old')
    host.querySelector<HTMLButtonElement>('[data-testid="archived-restore"]')?.click()
    await vi.waitFor(() => expect(restore).toHaveBeenCalledWith('old'))
  })

  it('shows only archived rows, skips empty workspaces and offers its own search', async () => {
    bind([row('old', { archived: true, cwd: '/a' }), row('one', { cwd: '/b' })])
    sessionInventory.setMode('archived')
    const host = mount(
      <SessionNavigation options={options([], [workspace('/a', '一'), workspace('/b', '二')])} t={zhT} />,
    )
    await vi.waitFor(() => expect(host.querySelector('[data-session="old"]')).not.toBeNull())
    expect(host.querySelectorAll('.workspace-group')).toHaveLength(1)
    expect(host.querySelector('[data-session="one"]')).toBeNull()
    expect(host.querySelector('[data-testid="archived-search"]')).not.toBeNull()
    expect(sessionInventory.getSnapshot().rows.map((item) => item.sessionId)).toEqual(['old'])
  })

  it('sends an empty archived filter back to the sessions with one click', async () => {
    bind([row('one')])
    sessionInventory.setMode('archived')
    const host = mount(
      <SessionNavigation options={options([], [workspace('/workspace', '主工作区')])} t={zhT} />,
    )
    await vi.waitFor(() => expect(host.querySelector('.agh-empty-state')).not.toBeNull())
    expect(host.querySelector('.agh-empty-state')?.textContent).toContain('暂无已归档会话。')
    labelled(host, '查看其他会话').click()
    await vi.waitFor(() => expect(sessionInventory.getSnapshot().mode).toBe('active'))
  })

  it.each(['clear', 'unmount', 'grouped active', 'all'])(
    'stops an archived search on %s without dropping the prefix',
    async (action) => {
      const pending = deferredPage()
      const { list } = bind([row('old', { archived: true })], 'more')
      list.mockReturnValueOnce(pending.promise).mockResolvedValueOnce({ items: [] })
      sessionInventory.setMode('archived')
      const host = mount(<SessionNavigation options={options([], [])} t={zhT} />)
      await vi.waitFor(() => labelled(host, zhT('nav.loadMore')))
      const search = host.querySelector('input') as HTMLInputElement
      type(search, 'late')
      await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2))
      if (action === 'clear') type(search, '')
      else if (action === 'unmount') cleanups.pop()?.()
      else sessionInventory.setMode(action === 'all' ? 'all' : 'active')
      await vi.waitFor(() => expect(sessionInventory.getSnapshot().status).toBe('idle'))
      pending.resolve({ items: [row('late', { archived: true })], next: 'stale' })
      await pending.promise
      expect(list.mock.calls.map(([params]) => params.cursor)).toEqual([undefined, 'more'])
      expect(sessionInventory.getSnapshot().hasMore).toBe(true)
      if (action === 'clear') expect(host.querySelector('[data-session="old"]')).not.toBeNull()
    },
  )

  it('leaves an archive search while keeping the ordinary first page in flight', async () => {
    const archivePage = deferredPage()
    const ordinaryPage = deferredPage()
    const listArchived = vi
      .fn<SessionInventoryApi['list']>()
      .mockResolvedValueOnce({ items: [row('old', { archived: true })], next: 'archive' })
      .mockReturnValueOnce(archivePage.promise)
    const list = vi.fn<SessionInventoryApi['list']>().mockReturnValue(ordinaryPage.promise)
    sessionInventory.bind({ list, listArchived, restore: vi.fn(), changed: vi.fn() })
    sessionInventory.setMode('archived')
    const host = mount(<SessionNavigation options={options([], [])} t={zhT} />)
    const search = await vi.waitFor(() => {
      expect(host.querySelector('[data-session="old"]')).not.toBeNull()
      const input = host.querySelector<HTMLInputElement>('[data-testid="archived-search"]')
      if (!input) throw new Error('the archived search did not render')
      return input
    })
    type(search, 'late')
    await vi.waitFor(() => expect(listArchived).toHaveBeenLastCalledWith({ limit: 500, cursor: 'archive' }))
    sessionInventory.setMode('all')
    await vi.waitFor(() => expect(host.querySelector('[data-testid="archived-search"]')).toBeNull())
    archivePage.resolve({ items: [row('late', { archived: true })] })
    ordinaryPage.resolve({ items: [row('ordinary')] })
    await vi.waitFor(() => expect(host.querySelector('[data-session="ordinary"]')).not.toBeNull())
    expect(host.querySelector('[data-session="late"]')).toBeNull()
    expect(list.mock.calls).toEqual([[{ limit: 500 }]])
  })

  it('searches both sidebar slots and reads the remaining archive once before declaring no matches', async () => {
    const pending = deferredPage()
    const chat = (id: string) => row(id, { archived: true, cwd: '/chats' })
    const { list } = bind([chat('OldChat'), row('Proj', { archived: true })], 'more')
    list.mockReturnValueOnce(pending.promise).mockResolvedValueOnce({ items: [chat('NewChat')] })
    sidebarGrouping.setGrouping('list')
    sessionInventory.setMode('archived')
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const slots = new SlotRegistry(ctx)
    const locale = zhLocaleService(ctx)
    const host = document.createElement('aside')
    document.body.append(host)
    const chats: WorkspaceEntry = { ...workspace('/chats', 'chats'), kind: 'chats' }
    const state = {
      sessions: [],
      workspaces: [workspace('/workspace', '主工作区'), chats],
      labels: new Map(),
      sessionPending: false,
      newDisabled: false,
    }
    const mountSidebar = () => mountSidebarRegion(slots, host, { state }, locale)
    const sidebar = mountSidebar()
    cleanups.push(sidebar.dispose)
    const search = () => host.querySelector<HTMLInputElement>('[data-testid="archived-search"]')
    const visible = (...ids: string[]) =>
      vi.waitFor(() => {
        const rows = host.querySelectorAll<HTMLElement>('[data-session]')
        expect([...rows].map((node) => node.dataset.session).sort()).toEqual(ids.sort())
      })
    const filter = (query: string, ...ids: string[]) => {
      const input = search()
      if (!input) throw new Error('the archived search did not render')
      type(input, query)
      return visible(...ids)
    }
    await visible('OldChat', 'Proj')
    await filter('Proj', 'Proj')
    await vi.waitFor(() => expect(host.querySelector('[aria-busy="true"]')).not.toBeNull())
    await filter('NewChat')
    expect(host.querySelector('.agh-empty-state')).toBeNull()
    pending.resolve({ items: [row('other', { archived: true })], next: 'last' })
    await visible('NewChat')
    expect(host.querySelector('.sidebar-leading [data-session="NewChat"]')).not.toBeNull()
    expect(host.querySelector('.agh-empty-state')).toBeNull()
    expect(list.mock.calls.map(([params]) => params.cursor)).toEqual([undefined, 'more', 'last'])
    sidebarGrouping.setGrouping('workspace')
    await vi.waitFor(() => expect(host.querySelector('[data-section="chats"]')).not.toBeNull())
    await visible('NewChat')
    sidebarGrouping.setGrouping('list')
    await vi.waitFor(() => expect(host.querySelector('.sidebar-leading')).not.toBeNull())
    await visible('NewChat')
    await filter('主工作区', 'Proj', 'other')
    await filter('不存在')
    expect(host.querySelector('.agh-empty-state')?.textContent).toContain('没有匹配的已归档会话。')
    expect([...host.querySelectorAll('button')].map((button) => button.textContent)).not.toContain(
      '查看其他会话',
    )
    const all = ['OldChat', 'Proj', 'other', 'NewChat']
    const expectUnfiltered = async () => {
      await visible(...all)
      expect(search()?.value).toBe('')
    }
    await filter('', ...all)
    await filter('Proj', 'Proj')
    sessionInventory.setMode('all')
    await vi.waitFor(() => expect(search()).toBeNull())
    sessionInventory.setMode('archived')
    await expectUnfiltered()
    await filter('Proj', 'Proj')
    const unbind = bindNavigationHistory({ ...sessionInventory })
    cleanups.push(unbind)
    sidebar.update({ ...state, currentId: 'Proj' })
    await expectUnfiltered()
    unbind()
    sidebar.update(state)
    await expectUnfiltered()
    await filter('Proj', 'Proj')
    sidebar.dispose()
    cleanups.push(mountSidebar().dispose)
    await expectUnfiltered()
  })

  it('remembers the grouping and the filter across a remount', async () => {
    bind([row('old', { archived: true })])
    sidebarGrouping.setGrouping('list')
    sessionInventory.setMode('archived')
    const first = mount(
      <SessionNavigation options={options([], [workspace('/workspace', '主工作区')])} t={zhT} />,
    )
    await vi.waitFor(() => expect(first.querySelector('[data-session="old"]')).not.toBeNull())
    const second = mount(
      <SessionNavigation options={options([], [workspace('/workspace', '主工作区')])} t={zhT} />,
    )
    expect(second.querySelector('.workspace-group')).toBeNull()
    expect(sessionInventory.getSnapshot().mode).toBe('archived')
    expect(sidebarGrouping.getSnapshot()).toBe('list')
  })
})

describe('full-list ordering', () => {
  it('sorts by last message, falls back to creation time and keeps unreadable rows in order', () => {
    const rows = [
      row('none'),
      row('created-later', { createdAt: '2026-10-02T00:00:00.000Z' }),
      row('messaged', { lastMessageAt: '2026-10-03T00:00:00.000Z' }),
    ]
    expect(sortSessionsByActivity(rows).map((entry) => entry.sessionId)).toEqual([
      'messaged',
      'created-later',
      'none',
    ])
  })

  it('puts pinned sessions first, then workspaces in sidebar order, then unregistered folders', () => {
    const rows = [
      { ...row('unbound'), cwd: undefined } as unknown as Row,
      row('in-b', { cwd: '/b' }),
      row('pinned', { cwd: '/b', pinnedAt: '2026-10-03T00:00:00.000Z' }),
      row('in-empty-a', { cwd: '/a' }),
    ]
    const groups = groupInventoryRows(rows, [
      workspace('/a', '一'),
      workspace('/b', '二'),
      workspace('/c', '三'),
    ])
    expect(groups.map((group) => group.id)).toEqual(['pinned', '/a', '/b', ''])
    expect(groups[0]?.rows.map((entry) => entry.sessionId)).toEqual(['pinned'])
    expect(groups[1]?.rows.map((entry) => entry.sessionId)).toEqual(['in-empty-a'])
    expect(groups[2]?.rows.map((entry) => entry.sessionId)).toEqual(['in-b'])
    expect(groups[3]?.rows.map((entry) => entry.sessionId)).toEqual(['unbound'])
  })

  it('never pins an archived row', () => {
    const groups = groupInventoryRows(
      [row('old', { archived: true, pinnedAt: '2026-10-03T00:00:00.000Z' })],
      [workspace('/workspace', '主工作区')],
    )
    expect(groups.map((group) => group.kind)).toEqual(['workspace'])
  })
})

describe('row time', () => {
  // 2026-10-28 15:00 local time; days count calendar days, not 24-hour spans.
  const now = new Date(2026, 9, 28, 15, 0, 0).getTime()
  const at = (year: number, month: number, day: number, hour = 0, minute = 0, second = 0) =>
    new Date(year, month, day, hour, minute, second).toISOString()
  it.each([
    [at(2026, 9, 28, 14, 59, 40), '刚刚'],
    [at(2026, 9, 28, 14, 35), '25分钟'],
    [at(2026, 9, 28, 0, 30), '14小时'],
    [at(2026, 9, 27, 23, 50), '昨天'],
    [at(2026, 9, 24, 12), '4天'],
    [at(2026, 9, 1), '10/1'],
    [at(2025, 11, 31), '2025/12/31'],
  ])('reads %s as %s', (iso, expected) => {
    expect(relativeTime(iso, zhT, 'zh-CN', now)).toBe(expected)
  })
  it('shows nothing when the list carries no readable time', () => {
    expect(relativeTime(undefined, zhT, 'zh-CN', now)).toBeUndefined()
    expect(relativeTime('', zhT, 'zh-CN', now)).toBeUndefined()
  })
})
