/** @vitest-environment happy-dom */

import { ADVANCED_SETTINGS_STORAGE_KEY, setAdvancedSettingsShown } from '@agnes/web-ui'
import { act, createElement, createRef } from 'react'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  Conversation,
  type ConversationChildContainers,
  EMPTY_SIDEBAR_STATE,
  SettingsBuiltin,
  SettingsPaneBuiltin,
  Sidebar,
} from '../src/index.js'
import type { SettingsNavigationEntry, SettingsRegionHandle } from '../src/settings.js'

const roots: Root[] = []
const englishText: Record<string, string> = {
  'settings-shell.appearanceTitle': 'General',
  'settings-shell.appearanceGroup': 'Appearance',
  'settings-shell.fontScale': 'Font size',
  'shell.install': 'Install from source',
  'button.refresh': 'Refresh Skill catalog',
  'shell.list.aria': 'Resource catalog',
  // 语言切换的三条文案由 web 包的 locale-catalog 提供，这里补进桩以便断言它确实渲染出来。
  'settings.appearance.language': 'Language',
  'settings.appearance.language.en': 'English',
  'settings.appearance.language.en.hint': 'Show the workbench in English',
  'settings.appearance.language.zh-CN': '简体中文',
  'settings.appearance.language.zh-CN.hint': 'Show the workbench in Simplified Chinese',
}
const enT = (key: string): string => englishText[key] ?? key

afterEach(() => {
  while (roots.length) roots.pop()?.unmount()
  document.body.replaceChildren()
  history.replaceState(null, '', '/')
  document.documentElement.lang = 'en'
  setAdvancedSettingsShown(false)
})

describe('independent core web-unit implementations', () => {
  it('mounts the model settings body and account dialog as React-owned surfaces', () => {
    const host = document.createElement('dialog')
    host.id = 'config'
    document.body.append(host)
    const shell = createRoot(host)
    roots.push(shell)
    flushSync(() => shell.render(createElement(SettingsBuiltin, { options: { translate: enT } })))
    const paneSlot = host.querySelector<HTMLElement>('#settings-pane-slot-model')
    if (!paneSlot) throw new Error('model settings slot is missing')
    const pane = createRoot(paneSlot)
    roots.push(pane)
    flushSync(() => pane.render(createElement(SettingsPaneBuiltin, { pane: 'model' })))

    expect(host.querySelector('#config-form')).toBeInstanceOf(HTMLFormElement)
    expect(host.querySelector('#model-settings-pane')).toBeTruthy()
    expect(host.querySelector('#config-accounts')).toBeTruthy()
    expect(host.querySelector('#settings-dsh-slot-settings-models-provider-card')).toBeTruthy()
    expect(host.querySelector('#account-dialog')).toBeInstanceOf(HTMLDialogElement)
    expect(host.querySelector('#config-provider')).toBeInstanceOf(HTMLSelectElement)
    expect(host.querySelector('#config-save')).toBeInstanceOf(HTMLButtonElement)
    expect(host.querySelector('#config-save')?.getAttribute('form')).toBe('config-form')
  })

  it('keeps one rail entry per everyday group, routes tabs by keyboard and removes disposed sections', () => {
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    roots.push(root)
    const region = createRef<SettingsRegionHandle>()
    let entries: SettingsNavigationEntry[] = [
      {
        id: 'model',
        group: 'accounts',
        titleKey: 'account',
        groupTitleKey: 'accounts',
        icon: 'accounts',
        order: 0,
        nativePane: 'model',
        navigationId: 'model-settings',
      },
      {
        id: 'first',
        group: 'security',
        titleKey: 'first',
        groupTitleKey: 'security',
        icon: 'security',
        order: 10,
      },
      {
        id: 'second',
        group: 'security',
        titleKey: 'second',
        groupTitleKey: 'security',
        icon: 'security',
        order: 11,
      },
    ]
    const changed = new Set<() => void>()
    flushSync(() =>
      root.render(
        createElement(SettingsBuiltin, {
          ref: region,
          options: {
            translate: (key) => key,
            sectionPages: createElement('p', { id: 'section-pages' }),
            sections: {
              entries: () => [...entries],
              subscribe: (listener) => {
                changed.add(listener)
                return () => {
                  changed.delete(listener)
                }
              },
            },
          },
        }),
      ),
    )
    for (const pane of ['model'] as const) {
      const slot = host.querySelector<HTMLElement>(`#settings-pane-slot-${pane}`)
      if (!slot) throw new Error('Missing settings pane slot')
      const paneRoot = createRoot(slot)
      roots.push(paneRoot)
      flushSync(() => paneRoot.render(createElement(SettingsPaneBuiltin, { pane })))
    }
    const nav = () => host.querySelectorAll('.settings-nav-group button[data-settings-group]')
    // Models, and one entry for the two security pages.
    expect(nav()).toHaveLength(2)
    expect(host.querySelector('#settings-search')).toBeNull()
    const sections = () => host.querySelector<HTMLElement>('#settings-sections-pane')
    expect(sections()?.hidden).toBe(true)
    expect(sections()?.querySelector('#section-pages')).toBeTruthy()
    host.querySelector<HTMLButtonElement>('[data-settings-section="first"]')?.click()
    // A section without a native pane shows in the dialog's own host.
    expect(sections()?.hidden).toBe(false)
    expect(host.querySelector<HTMLElement>('#model-settings-pane')?.hidden).toBe(true)
    // The panes that moved to full pages are no longer part of the dialog.
    for (const id of ['plugin', 'resource', 'archived', 'computer-use'])
      expect(host.querySelector(`#${id}-settings-pane`)).toBeNull()
    host
      .querySelector<HTMLButtonElement>('[role="tab"][data-settings-section="first"]')
      ?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    expect(document.activeElement?.getAttribute('data-settings-section')).toBe('second')
    expect(host.querySelector('#config-form')?.getAttribute('data-settings-section')).toBe('second')
    // The address owns the selected page, including sections supplied by replacement units.
    expect(new URL(location.href).searchParams.get('settings')).toBe('second')
    const nativeControl = host.querySelector('#model-settings')
    const tabControl = host.querySelector('#settings-section-tab-second')
    const content = host.querySelector('#settings-content-slots')
    expect(content?.parentElement?.id).toBe('config-form')
    expect(host.querySelector('#settings-pane-slots')?.parentElement).toBe(content)
    expect(host.querySelector('#settings-dsh-shell-slots')?.parentElement).toBe(content)
    expect(host.querySelector('#settings-section-tabs')?.parentElement).toBe(content)
    expect(sections()?.parentElement).toBe(content)
    const outlets = [...host.querySelectorAll('[data-agnes-dsh-slot]')]
    for (const listener of changed) listener()
    expect(host.querySelector('#model-settings')).toBe(nativeControl)
    for (const outlet of outlets) expect(host.contains(outlet)).toBe(true)
    expect(document.activeElement?.getAttribute('data-settings-section')).toBe('second')
    expect(document.activeElement?.getAttribute('role')).toBe('tab')
    host
      .querySelector('#config-form')
      ?.dispatchEvent(new CustomEvent('agnes:settings-route', { detail: 'second', bubbles: true }))
    expect(document.activeElement?.getAttribute('data-settings-section')).toBe('second')
    expect(document.activeElement?.getAttribute('role')).toBe('tab')
    const field = document.createElement('input')
    sections()?.append(field)
    field.focus()
    for (const listener of changed) listener()
    expect(document.activeElement).toBe(field)
    host.querySelector<HTMLButtonElement>('#model-settings')?.click()
    expect(sections()?.hidden).toBe(true)
    host.querySelector<HTMLButtonElement>('[data-settings-section="first"]')?.click()
    host
      .querySelector('#settings-section-tab-first')
      ?.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }))
    expect(document.activeElement).toBe(tabControl)
    // A shell reopen can reset the native pane before restoring the same deep link.
    region.current?.open('model')
    expect(sections()?.hidden).toBe(true)
    host
      .querySelector('#config-form')
      ?.dispatchEvent(new CustomEvent('agnes:settings-route', { detail: 'second', bubbles: true }))
    expect(sections()?.hidden).toBe(false)
    expect(host.querySelector<HTMLElement>('#model-settings-pane')?.hidden).toBe(true)
    // The group's rail entry stays current even though the page on screen is not the group's first.
    expect(host.querySelector('[data-testid="settings-nav-first"]')?.getAttribute('aria-current')).toBe(
      'page',
    )
    const marker = document.createElement('h3')
    marker.id = 'auxiliary-models'
    marker.tabIndex = -1
    host.querySelector('#model-settings-pane')?.append(marker)
    const link = document.createElement('a')
    link.href = '?settings=model#auxiliary-models'
    link.textContent = 'Models'
    sections()?.append(link)
    link.click()
    expect(host.querySelector<HTMLElement>('#model-settings-pane')?.hidden).toBe(false)
    expect(sections()?.hidden).toBe(true)
    expect(new URL(location.href).searchParams.get('settings')).toBe('model')
    expect(new URL(location.href).hash).toBe('#auxiliary-models')
    host
      .querySelector('#config-form')
      ?.dispatchEvent(new CustomEvent('agnes:settings-route', { detail: 'second', bubbles: true }))
    expect(sections()?.hidden).toBe(false)

    entries = [
      ...entries,
      {
        id: 'third',
        group: 'security',
        titleKey: 'third',
        groupTitleKey: 'security',
        icon: 'security',
        order: 12,
      },
    ]
    for (const listener of changed) listener()
    expect(nav()).toHaveLength(2)
    expect(host.querySelectorAll('#settings-section-tabs [role="tab"]')).toHaveLength(3)
    // A group of pages is named once above its tabs, and the tab list takes that name.
    const groupTitle = host.querySelector<HTMLElement>('#settings-group-title')
    expect(groupTitle?.hidden).toBe(false)
    expect(groupTitle?.textContent).not.toBe('')
    expect(groupTitle?.nextElementSibling?.id).toBe('settings-section-tabs')
    expect(host.querySelector('#settings-section-tabs')?.getAttribute('aria-labelledby')).toBe(
      'settings-group-title',
    )
    entries = entries.filter((entry) => entry.id !== 'second')
    for (const listener of changed) listener()
    expect(host.querySelector('[data-settings-section="second"]')).toBeNull()
    expect(host.querySelector('#config-form')?.getAttribute('data-settings-section')).toBe('model')
  })

  it('keeps one advanced entry and routes merged links and the terminal', async () => {
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    roots.push(root)
    let closed = 0
    let terminal = 0
    host.addEventListener('agnes:settings-terminal', () => terminal++)
    const entries: SettingsNavigationEntry[] = [
      {
        id: 'model',
        group: 'accounts',
        titleKey: 'Models',
        groupTitleKey: 'Accounts',
        icon: 'accounts',
        order: 0,
        nativePane: 'model',
        navigationId: 'model-settings',
      },
      {
        id: 'models',
        group: 'advanced',
        titleKey: 'Run configuration',
        groupTitleKey: 'Advanced',
        icon: 'agent',
        order: 80,
      },
      {
        id: 'diagnostics',
        group: 'advanced',
        titleKey: 'Runtime & diagnostics',
        groupTitleKey: 'Advanced',
        icon: 'diagnostics',
        order: 81,
      },
      {
        id: 'custom',
        group: 'vendor',
        titleKey: 'Preferences',
        groupTitleKey: 'Example plugin',
        icon: 'plug',
        order: 100,
      },
    ]
    const moved: unknown[] = []
    const options = {
      sections: { entries: () => entries, subscribe: () => () => undefined },
      translate: (key: string) => key,
      onClose: () => closed++,
      onMoved: (target: unknown) => moved.push(target),
    }
    flushSync(() => root.render(createElement(SettingsBuiltin, { options })))
    for (const pane of ['model', 'appearance'] as const) {
      const slot = host.querySelector<HTMLElement>(`#settings-pane-slot-${pane}`)
      if (!slot) throw new Error('Missing settings pane slot')
      const paneRoot = createRoot(slot)
      roots.push(paneRoot)
      flushSync(() => paneRoot.render(createElement(SettingsPaneBuiltin, { pane })))
    }
    const form = host.querySelector<HTMLFormElement>('#config-form')
    if (!form) throw new Error('Missing settings navigation controls')
    form.dataset.settingsView = 'detail'
    // A saved visibility preference does not hide the consolidated diagnostics entry.
    expect(host.querySelector('#settings-advanced')).not.toBeNull()
    expect(host.querySelector('[data-testid="settings-nav-models"]')).toBeNull()
    expect(host.querySelector('[data-testid="settings-nav-custom"]')?.textContent).toContain('Preferences')
    // A page that left settings is not opened here: its new home goes to the host.
    for (const id of ['search', 'skills', 'history'])
      form.dispatchEvent(new CustomEvent('agnes:settings-route', { detail: id, bubbles: true }))
    expect(moved).toEqual([
      { kind: 'page', page: 'plugins', tab: 'plugins.search' },
      { kind: 'page', page: 'plugins', tab: 'skills' },
      { kind: 'session-search' },
    ])
    expect(form.dataset.settingsSection).toBe('model')
    // An old link to an advanced page still opens it; the switch stays the reader's choice.
    form.dispatchEvent(new CustomEvent('agnes:settings-route', { detail: 'context', bubbles: true }))
    expect(form.dataset.settingsSection).toBe('models')
    expect(new URL(location.href).searchParams.get('settings')).toBe('models')
    expect(new URL(location.href).hash).toBe('')
    expect(host.querySelector<HTMLElement>('#settings-sections-pane')?.hidden).toBe(false)
    expect(host.querySelector('#settings-advanced')).not.toBeNull()
    expect(host.querySelector('[data-testid="settings-advanced-switch"]')).toBeNull()
    const advanced = host.querySelector<HTMLElement>('#settings-advanced')
    expect(advanced?.querySelectorAll('button[data-settings-section]')).toHaveLength(1)
    expect(host.querySelector('[data-testid="settings-nav-diagnostics"]')?.getAttribute('aria-current')).toBe(
      'page',
    )
    // The hub's echo of its canonical page keeps the subsection that was asked for.
    const revealed: FrameRequestCallback[] = []
    const frame = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((run) => {
      revealed.push(run)
      return 0
    })
    form.dispatchEvent(new CustomEvent('agnes:settings-route', { detail: 'models', bubbles: true }))
    expect(revealed).toHaveLength(1)
    // The page may commit its rows after that frame: the subsection opens once its row mounts.
    revealed[0]?.(0)
    const subsection = document.createElement('button')
    subsection.id = 'settings-subsection-context'
    subsection.dataset.settingsDrill = 'context'
    let opened = 0
    subsection.addEventListener('click', () => opened++)
    document.body.append(subsection)
    await vi.waitFor(() => expect(opened).toBe(1))
    // Once the subsection is on screen the link is spent: a back step to the page stays on the page.
    form.dispatchEvent(new CustomEvent('agnes:settings-route', { detail: 'models', bubbles: true }))
    expect(revealed).toHaveLength(1)
    frame.mockRestore()
    expect(form.dataset.settingsSection).toBe('models')
    expect(new URL(location.href).searchParams.get('settings')).toBe('models')
    host.querySelector<HTMLButtonElement>('#settings-back')?.click()
    expect(form.dataset.settingsView).toBe('list')
    expect(document.activeElement?.getAttribute('data-settings-section')).toBe('diagnostics')
    // The new navigation does not overwrite the old browser preference.
    expect(localStorage.getItem(ADVANCED_SETTINGS_STORAGE_KEY)).toBe('0')
    // The background tasks page is gone: its links open the workbench terminal, like the terminal's.
    for (const [index, id] of ['terminal', 'jobs'].entries()) {
      await act(async () => {
        form.dispatchEvent(new CustomEvent('agnes:settings-route', { detail: id, bubbles: true }))
      })
      expect(closed).toBe(index + 1)
      expect(terminal).toBe(index + 1)
      expect(new URL(location.href).searchParams.has('settings')).toBe(false)
    }
    await vi.waitFor(() => expect(document.querySelector('.agh-toast')?.textContent).toBeTruthy())
    expect(document.body.contains(document.querySelector('.agh-toast'))).toBe(true)
    expect(document.querySelector('.agh-toast-host')?.parentElement).toBe(document.body)
  })

  it('renders the appearance controls in English', () => {
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    roots.push(root)
    flushSync(() => root.render(createElement(SettingsPaneBuiltin, { pane: 'appearance', translate: enT })))
    expect(host.querySelector('input[name="agnes-theme"][value="system"]')).toBeInstanceOf(HTMLInputElement)
    // The appearance controller mounts the font-size Segmented into this labelled host.
    const fontScaleRow = host.querySelector('#font-scale-choices')?.closest('.agnes-settings-item')
    expect(fontScaleRow?.querySelector('.agnes-settings-item-label')?.textContent).toBe('Font size')
    expect(host.querySelector('#appearance-settings-pane h2')?.textContent).toBe('General')
    // 语言切换必须留在通用设置里：合并 origin/main 时它一度被整段冲掉，
    // 而当时的用例断言被改成只查配色和字号，回归没有被兜住。
    // The language and skin controls are pickers filled at run time, not options written here.
    const languageRow = host.querySelector('select#locale-select')?.closest('.agnes-settings-item')
    expect(languageRow?.querySelector('.agnes-settings-item-label')?.textContent).toBe('Language')
    expect(host.querySelector('select#skin-select + #skin-option-items')).toBeTruthy()
    expect(host.querySelector('input[name="agnes-locale"], input[name="agnes-skin"]')).toBeNull()
    // Appearance is one labelled group of rows; diagnostics has its own rail entry.
    expect(host.querySelector('.appearance-group h3')?.textContent).toContain('Appearance')
    expect(
      [...host.querySelectorAll('#appearance-settings-pane .agnes-settings-block')]
        .at(-1)
        ?.querySelector('[data-testid="settings-advanced-switch"]'),
    ).toBeNull()
  })

  it('keeps the conversation child contract in the web-units package', () => {
    const host = document.createElement('div')
    document.body.append(host)
    const ref = createRef<import('../src/index.js').ConversationHandle>()
    let children: ConversationChildContainers | undefined
    const root = createRoot(host)
    roots.push(root)

    flushSync(() =>
      root.render(
        createElement(Conversation, {
          ref,
          onMount: (value) => {
            children = value
          },
        }),
      ),
    )

    expect(host.querySelector('[data-agnes-region-unit="conversation"]')).toBeTruthy()
    expect(host.querySelector('#transcript')).toBeTruthy()
    expect(host.querySelector('#empty-state')).toBeTruthy()
    expect(host.querySelector('#new-content')).toBeInstanceOf(HTMLButtonElement)
    expect(children?.transcript.id).toBe('transcript')
    ref.current?.setEmptyStateVisible(true)
    expect(host.querySelector('#empty-state')?.hasAttribute('hidden')).toBe(false)
  })

  it('renders sidebar through injected host adapters while owning its surface', () => {
    const host = document.createElement('aside')
    document.body.append(
      host,
      Object.assign(document.createElement('button'), { id: 'sidebar-toggle' }),
      Object.assign(document.createElement('button'), { id: 'sidebar-backdrop' }),
    )
    const ref = createRef<import('../src/index.js').SidebarHandle>()
    let rendered = 0
    let disposed = 0
    const root = createRoot(host)
    roots.push(root)

    flushSync(() =>
      root.render(
        createElement(Sidebar, {
          ref,
          state: EMPTY_SIDEBAR_STATE,
          dependencies: {
            translate: (key) => key,
            renderNavigation: () => {
              rendered++
              return 'navigation'
            },
            bindSidebar: () => ({
              close: () => undefined,
              dismiss: () => undefined,
              dispose: () => {
                disposed++
              },
            }),
          },
        }),
      ),
    )

    expect(host.querySelector('[data-agnes-region-unit="sidebar"]')).toBeTruthy()
    expect(host.querySelector('#sessions')?.textContent).toBe('navigation')
    expect(rendered).toBeGreaterThan(0)
    root.unmount()
    expect(disposed).toBe(1)
  })

  it('keeps rail, header, tabs, URL, and pane atomic across Cloud -> Manage Local Credentials and tabbed general header', async () => {
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    roots.push(root)
    const region = createRef<import('../src/index.js').SettingsRegionHandle>()
    const entries: SettingsNavigationEntry[] = [
      {
        id: 'general',
        group: 'general',
        titleKey: 'Appearance & preferences',
        groupTitleKey: 'General',
        icon: 'general',
        order: 0,
        nativePane: 'appearance',
        navigationId: 'appearance-settings',
      },
      {
        id: 'voice',
        group: 'general',
        titleKey: 'Voice',
        groupTitleKey: 'General',
        icon: 'general',
        order: 1,
      },
      {
        id: 'model',
        group: 'accounts',
        titleKey: 'Accounts & models',
        groupTitleKey: 'Models & accounts',
        icon: 'accounts',
        order: 10,
        nativePane: 'model',
        navigationId: 'model-settings',
      },
      {
        id: 'models',
        group: 'accounts',
        titleKey: 'Run configuration',
        groupTitleKey: 'Models & accounts',
        icon: 'agent',
        order: 11,
      },
      {
        id: 'auxiliary',
        group: 'accounts',
        titleKey: 'Auxiliary models',
        groupTitleKey: 'Models & accounts',
        icon: 'agent',
        order: 12,
      },
      {
        id: 'security',
        group: 'security',
        titleKey: 'Permissions & credentials',
        groupTitleKey: 'Permissions & credentials',
        icon: 'security',
        order: 20,
      },
      {
        id: 'cloud-connection',
        group: 'cloud-connection',
        titleKey: 'Cloud connection',
        groupTitleKey: 'Cloud connection',
        icon: 'globe',
        order: 35,
      },
      {
        id: 'diagnostics',
        group: 'advanced',
        titleKey: 'settings-shell.page.diagnostics',
        groupTitleKey: 'settings-shell.advanced',
        icon: 'diagnostics',
        order: 80,
      },
      {
        id: 'background-jobs',
        group: 'advanced',
        titleKey: 'settings-shell.jobs',
        groupTitleKey: 'settings-shell.advanced',
        icon: 'terminal',
        order: 82,
      },
    ]
    const localeLabels: Record<string, string> = {
      'settings-shell.railTitle': 'Settings',
      'settings-shell.page.diagnostics': 'Advanced & diagnostics',
      'settings-shell.advanced': 'Advanced & diagnostics',
      'settings-shell.jobs': 'Jobs',
    }
    const options = {
      sections: { entries: () => entries, subscribe: () => () => undefined },
      translate: (key: string) => localeLabels[key] ?? key,
    }
    flushSync(() => root.render(createElement(SettingsBuiltin, { ref: region, options })))
    for (const pane of ['model', 'appearance'] as const) {
      const slot = host.querySelector<HTMLElement>(`#settings-pane-slot-${pane}`)
      if (!slot) throw new Error('Missing settings pane slot')
      const paneRoot = createRoot(slot)
      roots.push(paneRoot)
      flushSync(() => paneRoot.render(createElement(SettingsPaneBuiltin, { pane })))
    }
    const form = host.querySelector<HTMLFormElement>('#config-form')
    const tabs = host.querySelector<HTMLElement>('#settings-section-tabs')
    const title = host.querySelector<HTMLElement>('#settings-group-title')
    const sectionsPane = host.querySelector<HTMLElement>('#settings-sections-pane')
    if (!form || !tabs || !title || !sectionsPane) throw new Error('Missing settings shell elements')

    // Permanent Settings dialog title is always available for aria-labelledby regardless of active section.
    expect(host.querySelector('#settings-dialog-title')?.textContent).toBe('Settings')

    // General keeps #settings-group-title visible (never hidden) and labels #settings-section-tabs.
    form.dispatchEvent(new CustomEvent('agnes:settings-route', { detail: 'general', bubbles: true }))
    expect(title.hidden).toBe(false)
    expect(title.textContent).toBe('General')
    expect(tabs.hidden).toBe(false)
    expect(tabs.getAttribute('aria-labelledby')).toBe('settings-group-title')

    // Simulate real Chromium rAF + userAgent so a deferred open('model') rAF would previously clobber security.
    const uaDescriptor = Object.getOwnPropertyDescriptor(navigator, 'userAgent')
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 Chrome/130.0.0.0',
      configurable: true,
    })
    const queued: Map<number, FrameRequestCallback> = new Map()
    let nextId = 1
    const fakeRaf = Object.assign(
      (cb: FrameRequestCallback) => {
        const id = nextId++
        queued.set(id, cb)
        return id
      },
      { toString: () => 'function requestAnimationFrame() { [native code] }' },
    )
    const origRaf = globalThis.requestAnimationFrame
    const origCancel = globalThis.cancelAnimationFrame
    globalThis.requestAnimationFrame = fakeRaf as typeof requestAnimationFrame
    globalThis.cancelAnimationFrame = (id: number) => {
      queued.delete(id)
    }
    try {
      // Navigate to Cloud connection first.
      form.dispatchEvent(
        new CustomEvent('agnes:settings-route', { detail: 'cloud-connection', bubbles: true }),
      )
      expect(
        host.querySelector('[data-testid="settings-nav-cloud-connection"]')?.getAttribute('aria-current'),
      ).toBe('page')
      expect(tabs.hidden).toBe(true)

      // Trigger Cloud -> Manage Local Credentials even if open('model') fires right before routing.
      region.current?.open('model')
      form.dispatchEvent(new CustomEvent('agnes:settings-route', { detail: 'credentials', bubbles: true }))
      for (const cb of [...queued.values()]) cb(16)

      const snapshot = () => ({
        url: new URL(location.href).searchParams.get('settings'),
        section: form.dataset.settingsSection,
        railSecurity: host
          .querySelector('[data-testid="settings-nav-security"]')
          ?.getAttribute('aria-current'),
        railModel: host.querySelector('[data-testid="settings-nav-model"]')?.getAttribute('aria-current'),
        titleHidden: title.hidden,
        tabsHidden: tabs.hidden,
        sectionsHidden: sectionsPane.hidden,
        modelHidden: host.querySelector<HTMLElement>('#model-settings-pane')?.hidden,
      })
      const viaCloud = snapshot()
      expect(viaCloud).toEqual({
        url: 'security',
        section: 'security',
        railSecurity: 'page',
        railModel: null,
        titleHidden: true,
        tabsHidden: true,
        sectionsHidden: false,
        modelHidden: true,
      })

      // Direct navigation to security produces the exact same state.
      form.dispatchEvent(new CustomEvent('agnes:settings-route', { detail: 'model', bubbles: true }))
      form.dispatchEvent(new CustomEvent('agnes:settings-route', { detail: 'security', bubbles: true }))
      for (const cb of [...queued.values()]) cb(32)
      expect(snapshot()).toEqual(viaCloud)

      // Cross-section navigation remembers the opener and restores focus when returning after unmount.
      form.dispatchEvent(
        new CustomEvent('agnes:settings-route', { detail: 'cloud-connection', bubbles: true }),
      )
      const manageBtn = document.createElement('button')
      manageBtn.type = 'button'
      manageBtn.dataset.testid = 'cloud-manage-credentials'
      manageBtn.textContent = 'Manage local credentials'
      sectionsPane.append(manageBtn)
      manageBtn.focus()
      expect(document.activeElement).toBe(manageBtn)
      form.dispatchEvent(new CustomEvent('agnes:settings-route', { detail: 'credentials', bubbles: true }))
      manageBtn.remove()
      // Simulate navigating back to cloud-connection where the button remounts.
      const remountedManageBtn = document.createElement('button')
      remountedManageBtn.type = 'button'
      remountedManageBtn.dataset.testid = 'cloud-manage-credentials'
      remountedManageBtn.textContent = 'Manage local credentials'
      sectionsPane.append(remountedManageBtn)
      form.dispatchEvent(
        new CustomEvent('agnes:settings-route', { detail: 'cloud-connection', bubbles: true }),
      )
      for (const cb of [...queued.values()]) cb(48)
      expect(document.activeElement).toBe(remountedManageBtn)
      remountedManageBtn.remove()

      // Desktop Browser Back to a subpage restores the recorded opener even if PushHeader auto-focused its h2.
      history.pushState(null, '', '/?settings=security/auto-review')
      form.dispatchEvent(new CustomEvent('agnes:settings-route', { detail: 'security', bubbles: true }))
      const autoReviewLink = document.createElement('button')
      autoReviewLink.type = 'button'
      autoReviewLink.dataset.testid = 'auto-review-model-link'
      autoReviewLink.textContent = 'Configure auxiliary models'
      sectionsPane.append(autoReviewLink)
      autoReviewLink.click()
      autoReviewLink.focus()
      form.dispatchEvent(new CustomEvent('agnes:settings-route', { detail: 'auxiliary', bubbles: true }))
      autoReviewLink.remove()
      // Simulate Browser Back: URL returns to security/auto-review, PushHeader mounts & auto-focuses H2 before opener mounts.
      const pushHeader = document.createElement('header')
      pushHeader.className = 'agh-push-header'
      const subHeading = document.createElement('h2')
      subHeading.tabIndex = -1
      subHeading.textContent = 'Auto-review'
      pushHeader.append(subHeading)
      sectionsPane.append(pushHeader)
      history.replaceState(null, '', '/?settings=security/auto-review')
      form.dispatchEvent(new CustomEvent('agnes:settings-route', { detail: 'security', bubbles: true }))
      subHeading.focus()
      expect(document.activeElement).toBe(subHeading)
      // Opener mounts on the next commit; MutationObserver overrides transient H2 autofocus and restores opener.
      const remountedAutoReview = document.createElement('button')
      remountedAutoReview.type = 'button'
      remountedAutoReview.dataset.testid = 'auto-review-model-link'
      remountedAutoReview.textContent = 'Configure auxiliary models'
      sectionsPane.append(remountedAutoReview)
      await Promise.resolve()
      await Promise.resolve()
      expect(document.activeElement).toBe(remountedAutoReview)
      pushHeader.remove()
      remountedAutoReview.remove()

      // Mobile (390px) Browser Back restores the recorded visible opener instead of stopping on #settings-back.
      const origMatchMedia = window.matchMedia
      window.matchMedia = ((query: string) => ({
        matches: query.includes('767px'),
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      })) as typeof window.matchMedia
      try {
        form.dispatchEvent(
          new CustomEvent('agnes:settings-route', { detail: 'cloud-connection', bubbles: true }),
        )
        const backBtn = host.querySelector<HTMLButtonElement>('#settings-back')
        expect(document.activeElement).toBe(backBtn)
        const mobileManage = document.createElement('button')
        mobileManage.type = 'button'
        mobileManage.dataset.testid = 'cloud-manage-credentials'
        mobileManage.textContent = 'Manage local credentials'
        sectionsPane.append(mobileManage)
        // Simulate pointer click where activeElement may still be #settings-back when click fires.
        mobileManage.dispatchEvent(new MouseEvent('click', { bubbles: true }))
        form.dispatchEvent(new CustomEvent('agnes:settings-route', { detail: 'credentials', bubbles: true }))
        mobileManage.remove()
        const remountedMobileManage = document.createElement('button')
        remountedMobileManage.type = 'button'
        remountedMobileManage.dataset.testid = 'cloud-manage-credentials'
        remountedMobileManage.textContent = 'Manage local credentials'
        sectionsPane.append(remountedMobileManage)
        history.replaceState(null, '', '/?settings=cloud-connection')
        form.dispatchEvent(
          new CustomEvent('agnes:settings-route', { detail: 'cloud-connection', bubbles: true }),
        )
        for (const cb of [...queued.values()]) cb(96)
        expect(document.activeElement).toBe(remountedMobileManage)
        remountedMobileManage.remove()

        // Fix 3: Mobile Jobs (background-jobs) displays "Jobs", distinct from parent Diagnostics ("Advanced & diagnostics"),
        // and Security shares one unified title across locales.
        form.dispatchEvent(new CustomEvent('agnes:settings-route', { detail: 'diagnostics', bubbles: true }))
        expect(host.querySelector('#settings-content-slots > .agh-push-crumbs h2')?.textContent).toBe(
          'Advanced & diagnostics',
        )
        form.dispatchEvent(
          new CustomEvent('agnes:settings-route', { detail: 'background-jobs', bubbles: true }),
        )
        expect(host.querySelector('#settings-content-slots > .agh-push-crumbs h2')?.textContent).toBe('Jobs')
        const { settingsShellLocaleCatalog } = await import('../src/locales/settings-shell.js')
        expect(settingsShellLocaleCatalog.en['settings-shell.page.security']).toBe(
          settingsShellLocaleCatalog.en['settings-shell.group.security'],
        )
        expect(settingsShellLocaleCatalog['zh-CN']?.['settings-shell.page.security']).toBe(
          settingsShellLocaleCatalog['zh-CN']?.['settings-shell.group.security'],
        )
        expect(settingsShellLocaleCatalog.en['settings-shell.jobs']).toBe('Jobs')
        expect(settingsShellLocaleCatalog['zh-CN']?.['settings-shell.jobs']).toBe('作业')

        // Fix 2: Same-row pointer/touch return on mobile focuses #settings-back with data-pointer-focus="true",
        // while keyboard navigation clears it so the crisp solid keyboard focus ring appears.
        form.dispatchEvent(new CustomEvent('agnes:settings-route', { detail: 'security', bubbles: true }))
        const securityRail = host.querySelector<HTMLButtonElement>('[data-testid="settings-nav-security"]')
        expect(backBtn).not.toBeNull()
        expect(securityRail).not.toBeNull()
        backBtn?.dispatchEvent(new Event('pointerdown', { bubbles: true }))
        backBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
        expect(document.activeElement).toBe(securityRail)
        securityRail?.dispatchEvent(new Event('pointerdown', { bubbles: true }))
        securityRail?.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
        expect(document.activeElement).toBe(backBtn)
        expect(backBtn?.dataset.pointerFocus).toBe('true')
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))
        expect(backBtn?.dataset.pointerFocus).toBeUndefined()
        // Keyboard Back -> keyboard Enter on the same row preserves keyboard modality (no pointer suppression).
        backBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }))
        expect(document.activeElement).toBe(securityRail)
        securityRail?.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }))
        expect(document.activeElement).toBe(backBtn)
        expect(backBtn?.dataset.pointerFocus).toBeUndefined()
      } finally {
        window.matchMedia = origMatchMedia
      }
    } finally {
      globalThis.requestAnimationFrame = origRaf
      globalThis.cancelAnimationFrame = origCancel
      if (uaDescriptor) Object.defineProperty(navigator, 'userAgent', uaDescriptor)
    }
  })
})
