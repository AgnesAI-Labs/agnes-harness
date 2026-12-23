/** @vitest-environment happy-dom */

import { Context } from '@agnes/cordis'
import type { UINode } from '@agnes/protocol'
import { ClientResourceService, SessionService, SlotRegistry } from '@agnes/web-client'
import { getByRole } from '@testing-library/dom'
import { createElement } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { broadcast } from '../src/app/global-events.js'
import * as frameContext from '../src/backends/frame-context.js'
import { localSidebarProjection, registerWorkbenchController } from '../src/backends/local-workbench-bus.js'
import {
  APPROVAL_SLOT,
  CONVERSATION_SLOT,
  EMPTY_STATE_SLOT,
  mountApprovalRegion,
  mountConversationRegion,
  mountDshShellRegion,
  mountEmptyStateRegion,
  mountRightbarRegion,
  mountSettingsPaneRegion,
  mountSidebarRegion,
  mountTopbarRegion,
  mountTraceRegion,
  mountTranscriptRegion,
  SIDEBAR_SLOT,
  settingsPaneSlot,
  TOPBAR_SLOT,
  TRACE_SLOT,
  TRANSCRIPT_SLOT,
} from '../src/region-slots.js'
import { sidebarGrouping } from '../src/sidebar-grouping.js'
import { zhLocaleService } from './helpers/locale.js'

// A slot change commits in a few milliseconds, but a loaded runner has taken longer than the fixed
// sleeps these checks used before. Wait for the rendered state instead.
const committed = { timeout: 5_000 }

const mounts: Array<ReturnType<typeof mountEmptyStateRegion>> = []
const contexts: Context[] = []

async function registry(): Promise<SlotRegistry> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SlotRegistry)
  return (ctx as unknown as { slots: SlotRegistry }).slots
}

afterEach(async () => {
  while (mounts.length) mounts.pop()?.dispose()
  while (contexts.length) await contexts.pop()?.fiber.dispose()
  document.documentElement.lang = 'en'
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

describe('DSH top-level shell', () => {
  it('bridges main/conversation and exposes the root overlay host', async () => {
    const slots = await registry()
    const shell = mountDshShellRegion(slots)
    mounts.push(shell)
    const conversation = document.createElement('div')
    document.body.append(conversation)
    mounts.push(mountConversationRegion(slots, conversation))
    const remove = slots.register(
      { name: 'shell.overlay', id: 'fixture-shell-overlay', owner: 'fixture' },
      () => createElement('button', { id: 'fixture-shell-overlay-content', type: 'button' }, '全局浮层'),
    )
    await vi.waitFor(() => {
      expect(slots.spec('main')).toMatchObject({ kind: 'keyed', scope: 'root' })
      expect(slots.spec('main.conversation')).toMatchObject({ kind: 'single', scope: 'session-maybe' })
      expect(slots.spec('conversation.composer')).toMatchObject({ kind: 'chain', scope: 'session' })
      expect(slots.spec('conversation.composer.bar')).toMatchObject({
        kind: 'single',
        scope: 'session-maybe',
      })
      expect(conversation.querySelector('[data-slot="main"] #empty-state')).toBeTruthy()
      expect(
        document.querySelector('[data-agnes-dsh-shell-overlay] #fixture-shell-overlay-content'),
      ).toBeTruthy()
    }, committed)
    remove()
  })
})

describe('migrated empty-state region', () => {
  it('replaces the legacy children with one SlotOutlet-backed built-in unit', async () => {
    const slots = await registry()
    const section = document.createElement('section')
    section.id = 'empty-state'
    section.innerHTML = '<h2>legacy duplicate</h2>'
    document.body.append(section)

    mounts.push(mountEmptyStateRegion(slots, section))
    expect(section.textContent).not.toContain('legacy duplicate')
    await vi.waitFor(() => {
      expect(section.querySelector('[data-slot="ui:empty-state"]')).toBeTruthy()
      expect(section.querySelector('[data-agnes-region-unit="empty-state"]')).toBeTruthy()
      expect(section.querySelector('#empty-state-title')?.textContent).toBe('Agnes Harness')
      // The hero is one lockup: the mark sits beside the wordmark, and the wordmark is the heading.
      const lockup = section.querySelector('.empty-state-lockup')
      expect(!!lockup?.firstElementChild?.querySelector('.empty-brand-mark[aria-hidden="true"]')).toBe(true)
      expect(lockup?.lastElementChild?.id).toBe('empty-state-title')
      expect(lockup?.closest('h1, h2, h3, h4, h5, h6')).toBeTruthy()
      expect(section.querySelector('#empty-state-title')?.getAttribute('translate')).toBe('no')
      expect(section.querySelectorAll('.empty-brand-mark')).toHaveLength(1)
    }, committed)
  })

  it('names the product over its promise without starter cards or suggestion copy', async () => {
    const slots = await registry()
    const section = document.createElement('section')
    section.id = 'empty-state'
    document.body.append(section)
    mounts.push(mountEmptyStateRegion(slots, section, { locale: zhLocaleService() }))
    await vi.waitFor(() => {
      expect(section.querySelector('#empty-state-title')?.textContent).toBe('Agnes Harness')
      expect(section.querySelector('.empty-state-copy')?.textContent).toBe('以可信为根基，为真实世界而生。')
      expect(
        section.querySelectorAll(
          '[data-testid="agent-suggestion"], [data-testid="task-suggestions"], .empty-state-agents-note',
        ),
      ).toHaveLength(0)
      expect(section.textContent).not.toContain('业务 Agent 是装好就能用')
    }, committed)
  })

  it('replays the tagline on a new draft without remounting the brand or other hero slots', async () => {
    const slots = await registry()
    const section = document.body.appendChild(document.createElement('section'))
    mounts.push(mountEmptyStateRegion(slots, section, { locale: zhLocaleService() }))
    const tagline = () => section.querySelector('.empty-state-copy')
    await vi.waitFor(() => expect(tagline()?.getAttribute('data-phase')).toBe('sheen'), committed)
    const heading = section.querySelector('#empty-state-title')
    broadcast('agnes:draft-started')
    await vi.waitFor(() => expect(tagline()?.getAttribute('data-phase')).toBe('intro'), committed)
    expect(tagline()?.children).toHaveLength(Array.from('以可信为根基，为真实世界而生。').length)
    expect(section.querySelector('#empty-state-title')).toBe(heading)
    await vi.waitFor(() => expect(tagline()?.getAttribute('data-phase')).toBe('sheen'), committed)
  })

  it('allows a lower-priority replaceable unit without changing the outer section', async () => {
    const slots = await registry()
    const section = document.createElement('section')
    section.id = 'empty-state'
    document.body.append(section)
    mounts.push(mountEmptyStateRegion(slots, section))
    const remove = slots.register(
      { name: EMPTY_STATE_SLOT as string, id: 'plugin-empty-state', owner: 'fixture', priority: -1 },
      () => createElement('div', { 'data-fixture-unit': 'replacement' }, '替换空态'),
    )
    await vi.waitFor(() => {
      expect(section.id).toBe('empty-state')
      expect(section.textContent).toContain('替换空态')
      expect(section.textContent).not.toContain('app.emptyState.tagline')
    }, committed)
    remove()
  })

  it('mounts conversation hero child outlets inside the existing empty-state unit', async () => {
    const slots = await registry()
    const section = document.createElement('section')
    section.id = 'empty-state'
    document.body.append(section)
    mounts.push(mountEmptyStateRegion(slots, section))
    const remove = slots.register(
      { name: 'conversation.hero.workspace', id: 'fixture-hero-workspace', owner: 'fixture' },
      () => createElement('button', { id: 'fixture-hero-workspace', type: 'button' }, '选择工作区'),
    )
    await vi.waitFor(() => {
      expect(section.querySelector('[data-agnes-conversation-hero] #fixture-hero-workspace')).toBeTruthy()
      expect(section.querySelector('#empty-state-title')?.textContent).toBe('Agnes Harness')
    }, committed)
    remove()
  })
})

describe('migrated sidebar region', () => {
  it('renders component-owned controls behind a replaceable SlotOutlet', async () => {
    const slots = await registry()
    const sidebar = document.createElement('aside')
    sidebar.className = 'sidebar'
    sidebar.innerHTML =
      '<button id="new">新会话</button><nav id="sessions"></nav><button id="settings">设置</button>'
    document.body.append(sidebar)
    const locale = zhLocaleService()
    const mount = mountSidebarRegion(slots, sidebar, {}, locale)
    mounts.push(mount)
    mount.update({
      sessions: [],
      workspaces: [],
      labels: new Map(),
      locale: 'zh-CN',
      sessionPending: false,
      newDisabled: false,
    })

    expect(sidebar.querySelector('[data-testid=application-switch]')).toBeNull()
    expect(sidebar.querySelector('.application-footer')).toBeNull()
    expect(sidebar.querySelector('.sidebar-footer')?.textContent).not.toContain('本地用户')
    expect(sidebar.querySelector('[data-slot="ui:sidebar"]')).toBeTruthy()
    expect(sidebar.querySelectorAll('#new')).toHaveLength(1)
    expect(sidebar.querySelectorAll('#settings')).toHaveLength(1)
    expect(sidebar.querySelector('#new')?.getAttribute('aria-label')).toBe('新对话')
    locale.setLocale('en')
    expect(locale.getSnapshot()).toBe('en')
    expect(locale.t('sidebar.settings')).toBe('Settings')
    await vi.waitFor(
      () => expect(sidebar.querySelector('#settings')?.textContent).toBe('Settings'),
      committed,
    )
    expect(sidebar.querySelector('[data-testid=application-switch]')).toBeNull()
    expect(sidebar.querySelector('.sidebar-footer')?.textContent).not.toContain('Local user')
    expect(sidebar.querySelector('#new')?.getAttribute('aria-label')).toBe('New conversation')
    expect(sidebar.querySelector<HTMLButtonElement>('#new')?.disabled).toBe(false)
    locale.setLocale('zh-CN')
    await vi.waitFor(
      () => expect(sidebar.querySelector('#new')?.getAttribute('aria-label')).toBe('新对话'),
      committed,
    )
    const remove = slots.register(
      { name: SIDEBAR_SLOT as string, id: 'plugin-sidebar', owner: 'fixture', priority: -1 },
      () => createElement('div', { id: 'replacement-sidebar' }, '替换侧栏'),
    )
    await vi.waitFor(() => {
      expect(sidebar.querySelector('#replacement-sidebar')).toBeTruthy()
      expect(sidebar.querySelector('[data-testid=application-switch]')).toBeNull()
      expect(sidebar.querySelector('#new')).toBeNull()
    }, committed)
    const { applicationIdentity } = await import('@agnes/web-client')
    applicationIdentity.set({
      revision: 2,
      status: 'active',
      selection: {
        packageId: 'fixture/app',
        applicationId: 'fixture',
        integrity: `sha256-${'a'.repeat(64)}`,
        declarationDigest: 'b'.repeat(64),
        consentDigest: 'c'.repeat(64),
        bindingDigest: 'd'.repeat(64),
      },
      effective: null,
      candidates: [],
      assets: {},
    })
    await vi.waitFor(() => {
      expect(sidebar.querySelector('[data-testid=application-return]')?.textContent).toContain('返回官方界面')
      expect(sidebar.querySelector('[data-testid=application-switch]')?.textContent).toContain('切换应用')
      expect(sidebar.querySelector('[data-testid=application-return] svg')).not.toBeNull()
    }, committed)
    expect(sidebar.querySelector('[data-testid=application-switch]')?.getAttribute('href')).toBe(
      '?settings=application',
    )
    locale.setLocale('en')
    await vi.waitFor(() => {
      expect(sidebar.querySelector('[data-testid=application-return]')?.textContent).toContain(
        'Return to official UI',
      )
      expect(sidebar.querySelector('[data-testid=application-switch]')?.textContent).toContain(
        'Switch application',
      )
    }, committed)
    locale.setLocale('zh-CN')
    await vi.waitFor(
      () =>
        expect(sidebar.querySelector('[data-testid=application-return]')?.textContent).toContain(
          '返回官方界面',
        ),
      committed,
    )
    const adminModule = await import('../src/pages/admin-api.js')
    const clear = vi.fn(async (_revision: number) => {
      throw new Error('CONFIG_REVISION_CONFLICT')
    })
    const connection = vi.spyOn(adminModule, 'homeAdmin').mockResolvedValue({
      api: { clearApplication: clear },
      context: { readOnly: false, permissions: ['packages.activate'] },
    } as unknown as Awaited<ReturnType<typeof adminModule.homeAdmin>>)
    sidebar.querySelector<HTMLButtonElement>('[data-testid=application-return]')?.click()
    await vi.waitFor(() => {
      expect(clear).toHaveBeenCalledWith(2)
      expect(sidebar.querySelector('[role=alert]')?.textContent).toContain('未能恢复界面')
      expect(sidebar.querySelector('[data-testid=application-return]')).not.toBeNull()
    }, committed)
    connection.mockResolvedValue({
      api: { clearApplication: clear },
      context: { readOnly: true, permissions: [] },
    } as unknown as Awaited<ReturnType<typeof adminModule.homeAdmin>>)
    clear.mockClear()
    sidebar.querySelector<HTMLButtonElement>('[data-testid=application-return]')?.click()
    await vi.waitFor(() => expect(connection).toHaveBeenCalledTimes(2), committed)
    expect(clear).not.toHaveBeenCalled()
    connection.mockRestore()
    applicationIdentity.set(undefined)
    remove()
  })

  it('declares and renders the first DSH sidebar child slots without replacing the shell', async () => {
    vi.spyOn(frameContext, 'backendFrame').mockReturnValue(undefined)
    const project = (active: 'local' | 'cloud') =>
      localSidebarProjection.publish({ active, cloud: 'https://cloud.test', states: {} })
    const events: Record<string, unknown>[] = []
    const unregister = registerWorkbenchController({
      select: (backend) => events.push({ kind: 'sidebar-select', backend }),
      command: (backend, command) => events.push({ kind: 'sidebar-command', backend, command }),
      cloudAction: () => {},
      routeDiagnostics: () => false,
      localSnapshot: () => {},
    })
    const slots = await registry()
    const sidebar = document.createElement('aside')
    sidebar.className = 'sidebar'
    document.body.append(sidebar)
    mounts.push(
      mountSidebarRegion(
        slots,
        sidebar,
        {
          state: {
            sessions: [],
            workspaces: [],
            labels: new Map(),
            newDisabled: false,
            sessionPending: false,
          },
        },
        zhLocaleService(),
      ),
    )

    try {
      const remove = slots.register(
        { name: 'sidebar.footer.action', id: 'fixture-footer-action', owner: 'fixture' },
        () => createElement('button', { id: 'fixture-sidebar-action', type: 'button' }, '扩展动作'),
      )
      project('cloud')
      await vi.waitFor(() => {
        expect(sidebar.querySelector('#new')).toBeTruthy()
        expect(sidebar.querySelector('#fixture-sidebar-action')?.textContent).toBe('扩展动作')
        expect(getByRole(sidebar, 'tab', { name: /Local|本地/ })).toBeTruthy()
        expect(getByRole(sidebar, 'tab', { name: /Cloud|云端/ }).getAttribute('aria-selected')).toBe('true')
        expect(sidebar.querySelector('[data-testid=backend-group-cloud]')).toBeTruthy()
        expect(sidebar.querySelector('#fixture-sidebar-action')?.closest('.sidebar-footer')).toBeTruthy()
        expect(slots.entriesByOwner('fixture').map((entry) => entry.name)).toEqual(['sidebar.footer.action'])
      }, committed)
      remove()
      sidebar.querySelector<HTMLButtonElement>('#settings')?.click()
      expect(events.at(-1)).toMatchObject({
        kind: 'sidebar-command',
        backend: 'local',
        command: { kind: 'settings', section: 'model' },
      })
      sidebar.querySelector<HTMLButtonElement>('#new')?.click()
      expect(events.at(-1)).toMatchObject({
        kind: 'sidebar-command',
        backend: 'cloud',
        command: { kind: 'new' },
      })
      getByRole(sidebar, 'tab', { name: /Local|本地/ }).click()
      expect(events.at(-1)).toMatchObject({ kind: 'sidebar-select', backend: 'local' })
      project('local')
      await vi.waitFor(() => {
        const panel = getByRole(sidebar, 'tabpanel')
        expect(panel.querySelector('.backend-session-native')).toBeTruthy()
        expect(panel.querySelector('[data-section="workspaces"]')).toBeTruthy()
        expect(sidebar.querySelector('.sidebar-section-heading')).toBeNull()
      }, committed)
      sidebarGrouping.setGrouping('list')
      await vi.waitFor(() => {
        const panel = getByRole(sidebar, 'tabpanel')
        expect(panel.querySelector('[data-testid="session-inventory"]')).toBeTruthy()
        expect(panel.querySelector('#workspace-add')).toBeTruthy()
        expect(panel.querySelector('#session-view')).toBeTruthy()
      }, committed)
      sidebar.querySelector<HTMLButtonElement>('#session-view')?.click()
      const grouped = await vi.waitFor(() => {
        const item = document.querySelector<HTMLElement>('[data-testid="session-view-group-workspace"]')
        if (!item) throw new Error('missing workspace view option')
        return item
      }, committed)
      grouped.click()
      await vi.waitFor(() => expect(sidebar.querySelector('[data-section="workspaces"]')).toBeTruthy())
    } finally {
      sidebarGrouping.reset()
      unregister()
      localSidebarProjection.publish(undefined)
    }
  })

  it('keeps the workspace directory flow as a nested DSH outlet', async () => {
    const slots = await registry()
    const sidebar = document.createElement('aside')
    sidebar.className = 'sidebar'
    document.body.append(sidebar)
    mounts.push(mountSidebarRegion(slots, sidebar, {}, zhLocaleService()))

    const remove = slots.register(
      { name: 'sidebar.workspaces.directoryFlow', id: 'fixture-directory-flow', owner: 'fixture' },
      () => createElement('span', { id: 'fixture-directory-flow-content' }, '目录流程'),
    )
    await vi.waitFor(() => {
      // The grouped list carries the list tools, this outlet included, on its 项目 heading.
      expect(
        sidebar
          .querySelector('#fixture-directory-flow-content')
          ?.closest('[data-section="workspaces"] .sidebar-section-tools'),
      ).toBeTruthy()
    }, committed)
    remove()
  })
})

describe('migrated transcript region', () => {
  it('gives the component-owned timeline one stable leaf inside a replaceable SlotOutlet', async () => {
    const slots = await registry()
    const transcript = document.createElement('section')
    transcript.id = 'transcript'
    document.body.append(transcript)
    const newContentButton = document.createElement('button')
    document.body.append(newContentButton)
    const mount = mountTranscriptRegion(slots, transcript, { newContentButton })
    mounts.push(mount)
    const content = transcript.querySelector('#transcript-content')
    expect(content?.closest('[data-slot]')?.getAttribute('data-slot')).toBe('ui:transcript')
    const node: UINode = { kind: 'assistant', id: 'assistant-1', seq: 1, text: 'timeline item' }
    mount.render([node])
    expect(content?.querySelector('[data-node-id="assistant-1"]')?.textContent).toContain('timeline item')
    mount.render([node], [], { hasEarlier: true, loadEarlier: () => undefined })
    expect(transcript.querySelector<HTMLElement>('.transcript-earlier')?.hidden).toBe(false)
    const remove = slots.register(
      { name: TRANSCRIPT_SLOT as string, id: 'plugin-transcript', owner: 'fixture', priority: -1 },
      () => createElement('div', { id: 'replacement-transcript' }, '替换时间线'),
    )
    await vi.waitFor(() => {
      expect(transcript.querySelector('#replacement-transcript')).toBeTruthy()
      expect(transcript.querySelector('#transcript-content')).toBeNull()
    }, committed)
    remove()
  })

  it('declares transcript child slots and renders them beside the native fallback', async () => {
    const slots = await registry()
    slots.setSession('session-a')
    const transcript = document.createElement('section')
    const newContentButton = document.createElement('button')
    document.body.append(transcript, newContentButton)
    const mount = mountTranscriptRegion(slots, transcript, { newContentButton })
    mounts.push(mount)

    const removeActions = slots.register(
      { name: 'conversation.chat.assistant-actions', id: 'fixture-assistant-actions', owner: 'fixture' },
      () => createElement('span', { id: 'fixture-assistant-actions-content' }, '消息动作'),
    )
    const removeCordis = slots.register(
      { name: 'tool.view.cordis', key: 'bash', id: 'fixture-cordis', owner: 'fixture' },
      () => createElement('span', { id: 'fixture-cordis-content' }, 'Cordis 视图'),
    )

    mount.render([
      { kind: 'assistant', id: 'assistant-1', seq: 1, text: '回答' },
      {
        kind: 'tool',
        id: 'tool-1',
        seq: 2,
        toolUseId: 'call-1',
        name: 'bash',
        status: 'completed',
        summary: '执行命令',
        enforcement: { level: 'full', scope: ['file'] },
        children: [],
        slots: [],
      },
    ])
    await vi.waitFor(() => {
      expect(slots.spec('conversation.chat.assistant-actions')).toMatchObject({
        kind: 'list',
        scope: 'session',
      })
      expect(slots.spec('tool.view.cordis')).toMatchObject({ kind: 'keyed', scope: 'session' })
      expect(transcript.querySelector('#fixture-assistant-actions-content')?.textContent).toBe('消息动作')
      expect(transcript.querySelector('#fixture-cordis-content')?.textContent).toBe('Cordis 视图')
      expect(transcript.querySelector<HTMLElement>('[data-agnes-timeline-native]')?.hidden).toBe(false)
    }, committed)

    removeActions()
    removeCordis()
    mount.dispose()
    expect(slots.spec('conversation.chat.assistant-actions')).toBeUndefined()
    expect(slots.spec('tool.view.cordis')).toBeUndefined()
  })
})

describe('migrated settings panes', () => {
  it('mounts two independently owned pane rows and removing one leaves its sibling intact', async () => {
    const slots = await registry()
    const config = document.createElement('dialog')
    config.id = 'config'
    document.body.append(config)
    const mount = mountSettingsPaneRegion(slots, config)
    mounts.push(mount)

    expect(config.querySelector('[data-slot="ui:settings-pane.model"]')).toBeTruthy()
    expect(config.querySelector('[data-slot="ui:settings-pane.appearance"]')).toBeTruthy()
    expect(slots.entriesByOwner('@agnes/web-settings-model').map((entry) => entry.name)).toEqual([
      'ui:settings-pane.model',
    ])
    expect(slots.entriesByOwner('@agnes/web-settings-appearance').map((entry) => entry.name)).toEqual([
      'ui:settings-pane.appearance',
    ])
    // The panes that moved to full pages are not part of the dialog any more.
    for (const id of ['plugin', 'resource', 'archived', 'computer-use'])
      expect(config.querySelector(`#${id}-settings-pane`)).toBeNull()

    mount.open('appearance')
    expect(config.querySelector('#appearance-settings-pane')?.hasAttribute('hidden')).toBe(false)
    expect(config.querySelector('#model-settings-pane')?.hasAttribute('hidden')).toBe(true)
    mount.unmountPane('appearance')
    expect(config.querySelector('#appearance-settings-pane')).toBeNull()
    expect(config.querySelector('#model-settings-pane')).toBeTruthy()
    expect(slots.entries(settingsPaneSlot('appearance') as string)).toEqual([])
    expect(slots.entries(settingsPaneSlot('model') as string)).toHaveLength(1)
  })

  it('keeps every pane rendered after the locale changes', async () => {
    // The group's explanation sits behind its ⓘ: a note named by the localized text.
    const intro = () =>
      config
        .querySelector('#appearance-settings-pane .appearance-group [role="note"]')
        ?.getAttribute('aria-label')
    const slots = await registry()
    const config = document.createElement('dialog')
    config.id = 'config'
    document.body.append(config)
    const locale = zhLocaleService()
    const mount = mountSettingsPaneRegion(slots, config, {}, locale)
    mounts.push(mount)

    await vi.waitFor(() => expect(intro()).toContain('界面外观和语言'), committed)
    expect(config.querySelector('#appearance-settings-pane')?.textContent).toContain('通用')
    expect(config.querySelector('#model-settings-pane')?.textContent).toContain('模型与账号')
    const hosts = [
      ...config.querySelectorAll<HTMLElement>('[data-agnes-settings-pane-slot], [data-agnes-dsh-slot]'),
    ]
    const accounts = config.querySelector('#config-accounts')
    mount.open('appearance')
    const dark = config.querySelector<HTMLInputElement>('input[name="agnes-theme"][value="dark"]')
    dark?.click()
    dark?.focus()
    locale.setLocale('en')
    // Locale reconciliation keeps independent roots, controller bindings and the selected pane alive.
    await vi.waitFor(() => expect(intro()).toContain('Appearance and language'), committed)
    expect(config.querySelector('#appearance-settings-pane')?.textContent).toContain('General')
    // The pane's own copy follows the language; language names come from the picker, filled at run time.
    expect(config.querySelector('#appearance-settings-pane')?.textContent).toContain('Font size')
    // 模型面板的标题与说明也要跟着切换，而不是停在挂载时的语言。
    expect(config.querySelector('#model-settings-pane')?.textContent).toContain('Models & accounts')
    expect(config.querySelector('#model-settings-pane')?.textContent).not.toContain('模型与账号')
    for (const host of hosts) expect(config.querySelector(`#${host.id}`)).toBe(host)
    expect(config.querySelector('#config-accounts')).toBe(accounts)
    expect(config.querySelector('#model-settings-pane .agnes-settings-header button')).toBeNull()
    expect(config.querySelector('#appearance-settings-pane')?.hasAttribute('hidden')).toBe(false)
    expect(config.querySelector('#model-settings-pane')?.hasAttribute('hidden')).toBe(true)
    expect(dark?.checked).toBe(true)
    expect(document.activeElement).toBe(dark)
    locale.setLocale('zh-CN')
    expect(intro()).toContain('界面外观和语言')
    expect(config.querySelector('#appearance-settings-pane')?.textContent).toContain('通用')
    for (const host of hosts) expect(config.querySelector(`#${host.id}`)).toBe(host)
  })

  it('mounts DSH settings outlets at the existing pane controls', async () => {
    const slots = await registry()
    const config = document.createElement('dialog')
    config.id = 'config'
    document.body.append(config)
    const mount = mountSettingsPaneRegion(slots, config)
    mounts.push(mount)

    const removeHeader = slots.register(
      { name: 'settings.header', id: 'fixture-settings-header', owner: 'fixture' },
      () => createElement('span', { id: 'fixture-settings-header-content' }, '扩展设置头部'),
    )
    const removeFooter = slots.register(
      { name: 'settings.models.footer', id: 'fixture-settings-footer', owner: 'fixture' },
      () => createElement('span', { id: 'fixture-settings-footer-content' }, '扩展模型尾部'),
    )
    await vi.waitFor(() => {
      expect(
        config.querySelector('#fixture-settings-header-content')?.closest('#settings-dsh-shell-slots'),
      ).toBeTruthy()
      expect(
        config.querySelector('#fixture-settings-footer-content')?.closest('.config-workspace'),
      ).toBeTruthy()
      expect(config.querySelector('#config-accounts')).toBeTruthy()
      expect(config.querySelector('#account-dialog')).toBeTruthy()
    }, committed)

    mount.unmountPane('appearance')
    expect(config.querySelector('#fixture-settings-footer-content')).toBeTruthy()
    removeHeader()
    removeFooter()
  })
})

describe('migrated conversation region', () => {
  it('keeps child region nodes inside a replaceable conversation boundary', async () => {
    const slots = await registry()
    const conversation = document.createElement('div')
    conversation.id = 'conversation-shell'
    conversation.innerHTML = '<p id="legacy-conversation">legacy</p>'
    document.body.append(conversation)
    const mount = mountConversationRegion(slots, conversation)
    mounts.push(mount)
    expect(conversation.querySelector('#legacy-conversation')).toBeNull()
    expect(conversation.querySelector('[data-slot="ui:conversation"]')).toBeTruthy()
    expect(conversation.querySelector('#transcript')).toBeTruthy()
    expect(conversation.querySelector('#empty-state')).toBeTruthy()
    expect(conversation.querySelector('#new-content')).toBeInstanceOf(HTMLButtonElement)
    const remove = slots.register(
      { name: CONVERSATION_SLOT as string, id: 'plugin-conversation', owner: 'fixture', priority: -1 },
      () => createElement('div', { id: 'replacement-conversation' }, '替换对话'),
    )
    await vi.waitFor(() => {
      expect(conversation.querySelector('#replacement-conversation')).toBeTruthy()
      expect(conversation.querySelector('#transcript')).toBeNull()
    }, committed)
    remove()
    await vi.waitFor(() => {
      expect(conversation.querySelector('#transcript')).toBeTruthy()
      expect(conversation.querySelector('#empty-state')).toBeTruthy()
    }, committed)
  })

  it('exposes the session and session header DSH outlets inside the native conversation shell', async () => {
    const slots = await registry()
    const conversation = document.createElement('div')
    conversation.id = 'conversation-shell'
    document.body.append(conversation)
    mounts.push(mountConversationRegion(slots, conversation))
    slots.setSession('session-1')
    const removeSession = slots.register(
      { name: 'conversation.session', id: 'fixture-conversation-session', owner: 'fixture' },
      () => createElement('span', { id: 'fixture-conversation-session-content' }, '会话扩展'),
    )
    const removeHeader = slots.register(
      { name: 'conversation.session.header', id: 'fixture-conversation-header', owner: 'fixture' },
      () => createElement('span', { id: 'fixture-conversation-header-content' }, '会话头部扩展'),
    )
    await vi.waitFor(() => {
      expect(conversation.querySelector('#fixture-conversation-session-content')).toBeTruthy()
      expect(conversation.querySelector('#fixture-conversation-header-content')).toBeTruthy()
      expect(conversation.querySelector('#transcript')).toBeTruthy()
    }, committed)
    removeSession()
    removeHeader()
  })
})

describe('migrated topbar region', () => {
  it('renders component-owned controls behind a replaceable SlotOutlet', async () => {
    const slots = await registry()
    const topbar = document.createElement('header')
    topbar.className = 'topbar'
    topbar.innerHTML = '<p id="legacy-topbar">legacy</p>'
    document.body.append(topbar)
    const mount = mountTopbarRegion(slots, topbar, zhLocaleService())
    mounts.push(mount)
    expect(topbar.querySelector('#legacy-topbar')).toBeNull()
    expect(topbar.querySelector('[data-slot="ui:topbar"]')).toBeTruthy()
    expect(topbar.querySelector('#sidebar-toggle')).toBeTruthy()
    expect(topbar.querySelector('#task-title')?.textContent).toBe('新会话')
    mount.setTaskTitle('组件标题')
    mount.setStatus('运行中', 'running')
    mount.setConnectionState('connected')
    expect(topbar.querySelector('#task-title')?.textContent).toBe('组件标题')
    expect(topbar.querySelector('.run-status-phase > span:last-child')?.textContent).toBe('运行中')
    expect(topbar.querySelector<HTMLElement>('#status')?.dataset.state).toBe('running')
    expect(topbar.querySelector('#connection')?.textContent).toBe('本地后台已连接')
    const remove = slots.register(
      { name: TOPBAR_SLOT as string, id: 'plugin-topbar', owner: 'fixture', priority: -1 },
      () => createElement('div', { id: 'replacement-topbar' }, '替换顶部栏'),
    )
    await vi.waitFor(() => {
      expect(topbar.querySelector('#replacement-topbar')).toBeTruthy()
      expect(topbar.querySelector('#task-title')).toBeNull()
    }, committed)
    remove()
    await vi.waitFor(() => {
      expect(topbar.querySelector('#task-title')).toBeTruthy()
    }, committed)
  })
})

describe('migrated approval region', () => {
  it('renders a component-owned card and keeps action focus across same-key updates', async () => {
    const slots = await registry()
    const approval = document.createElement('section')
    approval.id = 'approval'
    approval.setAttribute('aria-live', 'polite')
    document.body.append(approval)
    const selected: string[] = []
    const mount = mountApprovalRegion(slots, approval)
    mounts.push(mount)
    slots.setSession('session-1')
    const removeDetail = slots.register(
      { name: 'conversation.approval.detail', id: 'fixture-approval-detail', owner: 'fixture' },
      () => createElement('p', { id: 'fixture-approval-detail-content' }, '扩展审批详情'),
    )
    expect(approval.getAttribute('aria-live')).toBe('polite')
    expect(approval.querySelector('#approval-content')).toBeTruthy()
    mount.render({
      key: 'approval-1',
      title: '需要你的确认',
      summary: '允许执行？',
      impact: '可能修改内容',
      preview: '{"path":"README.md"}',
      actions: [
        { id: 'allow', label: '允许', onSelect: () => selected.push('allow') },
        { id: 'reject', label: '拒绝', onSelect: () => selected.push('reject') },
        { id: 'cancel', label: '取消', onSelect: () => selected.push('cancel') },
      ],
      disabled: false,
    })
    await vi.waitFor(() => {
      expect(approval.hidden).toBe(false)
      expect(approval.querySelector('h2')?.textContent).toBe('需要你的确认')
      expect(approval.querySelector('pre')?.textContent).toBe('{"path":"README.md"}')
      expect(approval.querySelector('#fixture-approval-detail-content')?.textContent).toBe('扩展审批详情')
    }, committed)
    const allow = approval.querySelector<HTMLButtonElement>('[data-approval-action=allow]')
    allow?.focus()
    mount.render({
      key: 'approval-1',
      title: '需要你的确认',
      summary: '允许执行？',
      impact: '可能修改内容',
      actions: [
        { id: 'allow', label: '允许', onSelect: () => selected.push('allow') },
        { id: 'reject', label: '拒绝', onSelect: () => selected.push('reject') },
        { id: 'cancel', label: '取消', onSelect: () => selected.push('cancel') },
      ],
      disabled: true,
    })
    await vi.waitFor(() => {
      const disabledAllow = approval.querySelector<HTMLButtonElement>('[data-approval-action=allow]')
      expect(document.activeElement).not.toBe(disabledAllow)
      expect(disabledAllow?.disabled).toBe(true)
    }, committed)
    mount.render({
      key: 'approval-1',
      title: '需要你的确认',
      summary: '允许执行？',
      impact: '可能修改内容',
      actions: [
        { id: 'allow', label: '允许', onSelect: () => selected.push('allow') },
        { id: 'reject', label: '拒绝', onSelect: () => selected.push('reject') },
        { id: 'cancel', label: '取消', onSelect: () => selected.push('cancel') },
      ],
      disabled: false,
    })
    await vi.waitFor(() => {
      const restoredAllow = approval.querySelector<HTMLButtonElement>('[data-approval-action=allow]')
      expect(document.activeElement).toBe(restoredAllow)
    }, committed)
    approval.querySelector<HTMLButtonElement>('[data-approval-action=cancel]')?.click()
    expect(selected).toEqual(['cancel'])

    const remove = slots.register(
      { name: APPROVAL_SLOT as string, id: 'plugin-approval', owner: 'fixture', priority: -1 },
      () => createElement('div', { id: 'replacement-approval' }, '替换审批'),
    )
    await vi.waitFor(() => {
      expect(approval.querySelector('#replacement-approval')).toBeTruthy()
      expect(approval.querySelector('#approval-content')).toBeNull()
    }, committed)
    remove()
    await vi.waitFor(() => {
      expect(approval.querySelector('#approval-content')).toBeTruthy()
    }, committed)
    mount.render(undefined)
    await vi.waitFor(() => {
      expect(approval.hidden).toBe(true)
    }, committed)
    removeDetail()
  })
})

describe('migrated trace region', () => {
  it.each(['available', 'getter', 'read', 'write'])(
    'restores each session’s view after slot remounts and plugin replacement (storage: %s)',
    async (storage) => {
      const slots = await registry()
      slots.setSession('a')
      const trace = document.createElement('aside')
      const toggle = document.createElement('button')
      const chat = document.createElement('button')
      const conversation = document.createElement('div')
      trace.id = 'trace-panel'
      toggle.id = 'view-trace'
      chat.id = 'view-chat'
      conversation.id = 'conversation-shell'
      document.documentElement.lang = 'zh-CN'
      document.body.append(trace, toggle, chat, conversation)
      const deny = (): never => {
        throw new DOMException('Storage denied', 'SecurityError')
      }
      if (storage === 'getter') vi.spyOn(globalThis, 'sessionStorage', 'get').mockImplementation(deny)
      const saved = new Map([['agnes.web.tracePanel', 'open']])
      const store = {
        getItem(key: string) {
          if (storage === 'read') deny()
          return saved.get(key) ?? null
        },
        setItem(key: string, value: string) {
          if (storage === 'write') deny()
          saved.set(key, value)
        },
      }
      const mount = mountTraceRegion(slots, trace, {
        toggle,
        chatToggle: chat,
        conversation,
        ...(storage !== 'getter' && { store }),
      })
      mounts.push(mount)
      const render = (sessionId: string, hasEarlier = false) => {
        const node: UINode = { kind: 'assistant', id: sessionId, seq: 1, text: `trace ${sessionId}` }
        mount.render([node], [], { sessionId, hasEarlier })
      }
      const switchTo = async (sessionId: string | undefined) => {
        const previous = trace.querySelector('#trace-content')
        slots.setSession(sessionId)
        await vi.waitFor(() => {
          const current = trace.querySelector('#trace-content')
          expect(current).toBeTruthy()
          expect(current).not.toBe(previous)
        }, committed)
        if (sessionId === 'b') expect(mount.isOpen()).toBe(false)
        if (sessionId) render(sessionId)
        else mount.render([], [])
      }
      const expectView = (sessionId?: string) => {
        expect(trace.hidden).toBe(!sessionId)
        expect(conversation.hidden).toBe(!!sessionId)
        if (sessionId) expect(trace.textContent).toContain(`trace ${sessionId}`)
      }
      expect(trace.querySelector('[data-slot="ui:trace"]')).toBeTruthy()
      const legacyOpen = storage === 'available' || storage === 'write'
      expect(mount.isOpen()).toBe(legacyOpen)
      render('a')
      expectView(legacyOpen ? 'a' : undefined)
      chat.click()
      toggle.click()
      expectView('a')
      render('a', true)
      expect(trace.textContent).toContain('更早记录未加载')

      await switchTo('b')
      expectView()
      toggle.click()
      expectView('b')
      expect(trace.textContent).not.toContain('trace a')
      chat.click()
      expectView()
      await switchTo('a')
      expectView('a')
      await switchTo('b')
      expectView()
      await switchTo('a')
      expectView('a')

      const remove = slots.register(
        { name: TRACE_SLOT as string, id: 'plugin-trace', owner: 'fixture', priority: -1 },
        () => createElement('div', { id: 'replacement-trace' }, '替换轨迹'),
      )
      await vi.waitFor(() => {
        expect(trace.querySelector('#replacement-trace')).toBeTruthy()
        expect(trace.querySelector('#trace-content')).toBeNull()
      }, committed)
      remove()
      await vi.waitFor(() => expect(trace.querySelector('#trace-content')).toBeTruthy(), committed)
      render('a')
      expectView('a')
      await switchTo(undefined)
      expectView()
    },
  )
})

describe('DSH rightbar region', () => {
  it('keeps the second display surface hidden until a session contribution is live', async () => {
    const slots = await registry()
    const rightbar = document.createElement('aside')
    rightbar.id = 'rightbar-panel'
    document.body.append(rightbar)
    const mount = mountRightbarRegion(slots, rightbar, {}, zhLocaleService())
    mounts.push(mount)

    expect(rightbar.hidden).toBe(true)
    const remove = slots.register(
      { name: 'rightbar.session', id: 'fixture-rightbar-session', owner: 'fixture' },
      () => createElement('section', { id: 'fixture-rightbar-content' }, '右侧扩展面板'),
    )
    slots.setSession('session-1')
    await vi.waitFor(() => {
      expect(rightbar.hidden).toBe(false)
      expect(rightbar.querySelector('#fixture-rightbar-content')?.textContent).toBe('右侧扩展面板')
      expect(rightbar.querySelector('[data-slot="rightbar.session"]')).toBeTruthy()
    }, committed)

    remove()
    await vi.waitFor(() => {
      expect(rightbar.hidden).toBe(true)
    }, committed)
  })

  it('mounts document and guide child slots with a safe document renderer fallback', async () => {
    const slots = await registry()
    const rightbar = document.createElement('aside')
    document.body.append(rightbar)
    const mount = mountRightbarRegion(
      slots,
      rightbar,
      {
        document: { id: 'doc-1', title: '指南', kind: 'markdown', content: '# 右栏文档' },
      },
      zhLocaleService(),
    )
    mounts.push(mount)
    slots.setSession('session-1')
    await vi.waitFor(() => {
      expect(rightbar.hidden).toBe(false)
      expect(rightbar.querySelector('[data-agnes-rightbar-session]')).toBeTruthy()
      expect(rightbar.querySelector('[data-rightbar-tab="document"] h1')?.textContent).toBe('右栏文档')
      expect(slots.spec('sidebar.right.tab.document')).toMatchObject({ kind: 'keyed', scope: 'session' })
      expect(slots.spec('sidebar.right.tab.guide')).toMatchObject({ kind: 'chain', scope: 'session' })
    }, committed)

    const remove = slots.register(
      {
        name: 'sidebar.right.tab.document',
        key: 'markdown',
        id: 'fixture-document',
        owner: 'fixture',
        priority: -1,
      },
      ({ owner }: { owner?: { title?: string } }) =>
        createElement('strong', { id: 'fixture-document-renderer' }, owner?.title ?? '替换文档'),
    )
    await vi.waitFor(() => {
      expect(rightbar.querySelector('#fixture-document-renderer')?.textContent).toBe('指南')
    }, committed)
    remove()
  })

  it('retires Markdown on plugin replacement, returns, then loads a resource without nested roots', async () => {
    const slots = await registry()
    const host = document.createElement('aside')
    document.body.append(host)
    const session = new SessionService(contexts.at(-1) as Context, 'session-1')
    const artifact = { sha256: 'f'.repeat(64), size: 2, mime: 'text/plain' }
    const call = vi.fn(async () => ({
      ok: true,
      status: 200,
      artifact,
      acceptRanges: 'bytes',
      contentLength: 2,
      etag: `"${artifact.sha256}"`,
      base64: 'SGk=',
    }))
    const resources = new ClientResourceService(contexts.at(-1) as Context, { call } as never, session)
    const original = console.error.bind(console)
    const errors = vi.spyOn(console, 'error').mockImplementation((...args) => original(...args))
    try {
      const markdown = mountRightbarRegion(
        slots,
        host,
        {
          session,
          document: { id: 'markdown', kind: 'markdown', content: '# Before replacement' },
        },
        zhLocaleService(),
      )
      mounts.push(markdown)
      await vi.waitFor(() => expect(host.querySelector('h1')?.textContent).toBe('Before replacement'))
      const remove = slots.register(
        {
          name: 'sidebar.right.tab.document',
          key: 'markdown',
          id: 'replacement',
          owner: 'fixture',
          priority: -1,
        },
        () => createElement('button', { type: 'button' }, 'Replacement'),
      )
      await vi.waitFor(() => expect(host.querySelector('button')?.textContent).toBe('Replacement'))
      expect(host.querySelector('h1')).toBeNull()
      remove()
      await vi.waitFor(() => expect(host.querySelector('h1')?.textContent).toBe('Before replacement'))
      markdown.dispose()
      markdown.dispose()
      const next = mountRightbarRegion(
        slots,
        host,
        {
          session,
          resources,
          document: { id: 'next', kind: 'text', laneId: 'lane', artifact },
        },
        zhLocaleService(),
      )
      mounts.push(next)
      await vi.waitFor(() => expect(host.querySelector('pre')?.textContent).toBe('Hi'))
      expect(call.mock.calls).toHaveLength(1)
      next.dispose()
      expect(host.textContent).toBe('')
      expect(errors.mock.calls.filter((args) => /flushSync|unmount a root/.test(String(args[0])))).toEqual([])
    } finally {
      errors.mockRestore()
    }
  })

  it('loads an artifact-backed document through the session resource service', async () => {
    const slots = await registry()
    const rightbar = document.createElement('aside')
    document.body.append(rightbar)
    const session = new SessionService(contexts.at(-1) as Context, 'session-1')
    const artifact = { sha256: 'd'.repeat(64), size: 8, mime: 'text/plain' }
    const resources = new ClientResourceService(
      contexts.at(-1) as Context,
      {
        call: async () => ({
          ok: true as const,
          status: 200 as const,
          artifact,
          acceptRanges: 'bytes' as const,
          contentLength: 8,
          etag: `"${artifact.sha256}"`,
          base64: 'RFNILWRvYyE=',
        }),
      } as never,
      session,
    )
    const mount = mountRightbarRegion(
      slots,
      rightbar,
      {
        session,
        resources,
        document: {
          id: 'artifact-doc',
          title: '产物',
          kind: 'text',
          laneId: 'lane-a',
          artifact,
        },
      },
      zhLocaleService(),
    )
    mounts.push(mount)

    await vi.waitFor(() => {
      expect(rightbar.querySelector('pre')?.textContent).toBe('DSH-doc!')
    }, committed)
  })

  it('says a screenshot was removed by the retention policy when the daemon answers 410', async () => {
    const slots = await registry()
    const rightbar = document.createElement('aside')
    document.body.append(rightbar)
    const session = new SessionService(contexts.at(-1) as Context, 'session-1')
    const artifact = { sha256: 'e'.repeat(64), size: 8, mime: 'image/png' }
    const resources = new ClientResourceService(
      contexts.at(-1) as Context,
      {
        call: async () => ({ ok: false as const, status: 410 as const, code: 'artifact_reclaimed' }),
      } as never,
      session,
    )
    mounts.push(
      mountRightbarRegion(
        slots,
        rightbar,
        {
          session,
          resources,
          document: { id: 'reclaimed-shot', title: '截图', kind: 'image', laneId: 'lane-a', artifact },
        },
        zhLocaleService(),
      ),
    )

    await vi.waitFor(() => {
      expect(rightbar.querySelector('pre')?.textContent).toBe('截图已按保留策略清理')
    }, committed)
  })
})
