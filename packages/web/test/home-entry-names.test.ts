/** @vitest-environment happy-dom */

import { Context } from '@agnes/cordis'
import {
  applicationIdentity,
  homeEntries,
  homeNavigation,
  reserveHomeEntry,
  resolveHomeEntry,
} from '@agnes/web-client'
import { fireEvent, getByRole, waitFor } from '@testing-library/dom'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { openApplicationHome } from '../src/application.js'
import { createReconciler, type ReadyClientModule } from '../src/client-modules/reconcile.js'
import { deferHomePage } from '../src/pages/deferred.js'
import { registerBuiltinHomeEntries } from '../src/pages/entries.js'
import { activeHomeEntry } from '../src/pages/host.js'
import { DEFAULT_MHS_SITE_URL, resolveMhsSiteUrl } from '../src/pages/mhs-site-url.js'
import { HomeEntriesNav } from '../src/regions/home-entries.js'
import { enT, zhLocaleService, zhT } from './helpers/locale.js'

vi.mock('../src/pages/admin-api.js', () => ({
  homeAdmin: async () => ({ api: { candidatesList: async () => ({ candidates: [] }) } }),
}))

describe('home entry names', () => {
  let dispose: (() => void) | undefined
  afterEach(() => {
    homeNavigation.close()
    applicationIdentity.set(undefined)
    dispose?.()
    dispose = undefined
  })

  it('names the agents page in both languages without a secondary category', () => {
    expect(enT('home.entry.agents')).toBe('Agents')
    expect(zhT('home.entry.agents')).toBe('智能体')
    dispose = registerBuiltinHomeEntries()
    expect(homeEntries.get('agents')?.subtitleKey).toBeUndefined()
  })
  it.each([
    ['mhs', 'MHS', 40, 'nav-mhs'],
    ['rsi', 'RSI', 50, 'nav-rsi'],
  ])('offers %s as a primary bilingual page', async (id, name, order, icon) => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
    const titleKey = `home.entry.${id}`
    expect(enT(titleKey)).toBe(name)
    expect(zhT(titleKey)).toBe(name)
    dispose = registerBuiltinHomeEntries()
    expect(homeEntries.get(id)).toMatchObject({ order, icon, titleKey, placement: 'primary' })
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    try {
      for (const t of [enT, zhT]) {
        await act(async () => {
          homeNavigation.close()
          root.render(createElement(HomeEntriesNav, { t }))
        })
        const button = getByRole(host, 'button', { name })
        expect(button.textContent).toBe(name)
        expect(button.querySelector('svg path[d]')).not.toBeNull()
        expect(button.getAttribute('aria-current')).toBeNull()
        await act(async () => fireEvent.click(button))
        expect(homeNavigation.getSnapshot()).toEqual({ id })
        expect(button.getAttribute('aria-current')).toBe('page')
      }
    } finally {
      await act(async () => root.unmount())
      host.remove()
    }
  })
  it('renders MHS as a bilingual embedded in-app iframe page', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
    expect(resolveMhsSiteUrl('zh-CN', 'http://127.0.0.1:4321')).toBe('http://127.0.0.1:4321/')
    expect(resolveMhsSiteUrl('en', 'http://127.0.0.1:4321/')).toBe('http://127.0.0.1:4321/en/')
    expect(resolveMhsSiteUrl('zh-CN', 'https://*.example.com')).toBe(`${DEFAULT_MHS_SITE_URL}/`)
    expect(resolveMhsSiteUrl('en', 'https://*.agnes-ai.cn/en/')).toBe(`${DEFAULT_MHS_SITE_URL}/en/`)
    const configMeta = document.head.appendChild(document.createElement('meta'))
    configMeta.id = 'agnes-config'
    configMeta.dataset.mhsSite = 'http://127.0.0.1:4321'
    try {
      expect(resolveMhsSiteUrl('zh-CN')).toBe('http://127.0.0.1:4321/')
      expect(resolveMhsSiteUrl('en')).toBe('http://127.0.0.1:4321/en/')
      configMeta.dataset.mhsSite = 'https://*.example.com'
      expect(resolveMhsSiteUrl('zh-CN')).toBe(`${DEFAULT_MHS_SITE_URL}/`)
    } finally {
      configMeta.remove()
    }
    dispose = registerBuiltinHomeEntries()
    expect(homeEntries.get('mhs')?.placement).toBe('primary')
    expect(homeEntries.get('mhs2')).toBeUndefined()
    const requestedUrls: string[] = []
    const happySettings = (
      window as unknown as {
        happyDOM: {
          settings: {
            disableIframePageLoading: boolean
            fetch: { interceptor: unknown }
          }
        }
      }
    ).happyDOM.settings
    const previousIframeLoading = happySettings.disableIframePageLoading
    const previousInterceptor = happySettings.fetch.interceptor
    happySettings.disableIframePageLoading = true
    happySettings.fetch.interceptor = {
      beforeAsyncRequest: async ({ request }: { request: { url: string } }) => {
        requestedUrls.push(request.url)
        return new Response('', { status: 200 })
      },
    }
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    try {
      await act(async () => root.render(createElement(HomeEntriesNav, { t: zhT })))
      const mhsButton = host.querySelector('[data-testid="home-entry-mhs"]')
      expect(mhsButton?.tagName).toBe('BUTTON')
      expect(mhsButton?.getAttribute('aria-current')).toBeNull()
      if (!mhsButton) throw new Error('mhs button missing')
      await act(async () => {
        fireEvent.click(mhsButton)
      })
      expect(homeNavigation.getSnapshot()?.id).toBe('mhs')
      expect(host.querySelector('[data-testid="home-entry-mhs"]')?.getAttribute('aria-current')).toBe('page')
      const mhsEntry = homeEntries.get('mhs')
      if (!mhsEntry) throw new Error('mhs entry missing')
      const MhsEmbeddedPage = mhsEntry.component
      document.body.classList.remove('sidebar-collapsed')
      await act(async () => root.render(createElement(MhsEmbeddedPage, { context: { t: zhT } })))
      const zhFrame = await waitFor(() => {
        const frame = host.querySelector('[data-testid="mhs-embed-frame"]')
        if (!frame) throw new Error('mhs zh iframe missing')
        return frame
      })
      // Flush React's post-commit passive effects after React.lazy resolves before firing window events.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
      expect(zhFrame.tagName).toBe('IFRAME')
      expect(zhFrame.getAttribute('src')).toBe(`${DEFAULT_MHS_SITE_URL}/`)
      expect(document.body.classList.contains('sidebar-collapsed')).toBe(false)
      expect(host.querySelector('[data-testid="mhs-embed-bar"]')).toBeNull()
      await act(async () => {
        window.dispatchEvent(new Event('offline'))
      })
      expect(host.querySelector('[data-testid="mhs-embed-bar"]')?.getAttribute('data-offline')).toBe('true')
      expect(host.querySelector('[data-testid="mhs-network-hint"]')?.textContent).toBe(
        zhT('home.mhs.offlineHint'),
      )
      const zhExternal = host.querySelector('[data-testid="mhs-open-external"]')
      expect(zhExternal?.tagName).toBe('A')
      expect(zhExternal?.getAttribute('href')).toBe(`${DEFAULT_MHS_SITE_URL}/`)
      expect(zhExternal?.getAttribute('target')).toBe('_blank')
      expect(zhExternal?.getAttribute('rel')).toBe('noopener noreferrer')
      expect(zhExternal?.textContent).toContain('在浏览器中打开')
      await act(async () => {
        window.dispatchEvent(new Event('online'))
      })
      expect(host.querySelector('[data-testid="mhs-embed-bar"]')).toBeNull()
      await act(async () => root.render(createElement(MhsEmbeddedPage, { context: { t: enT } })))
      const enFrame = await waitFor(() => {
        const frame = host.querySelector('[data-testid="mhs-embed-frame"]')
        if (!frame) throw new Error('mhs en iframe missing')
        return frame
      })
      expect(enFrame.getAttribute('src')).toBe(`${DEFAULT_MHS_SITE_URL}/en/`)
      expect(host.querySelector('[data-testid="mhs-embed-bar"]')).toBeNull()
      await act(async () => {
        window.dispatchEvent(new Event('offline'))
      })
      expect(host.querySelector('[data-testid="mhs-network-hint"]')?.textContent).toBe(
        enT('home.mhs.offlineHint'),
      )
      const enExternal = host.querySelector('[data-testid="mhs-open-external"]')
      expect(enExternal?.getAttribute('href')).toBe(`${DEFAULT_MHS_SITE_URL}/en/`)
      expect(enExternal?.textContent).toContain('Open in browser')
      await act(async () => {
        window.dispatchEvent(new Event('online'))
      })
      await act(async () => root.unmount())
      expect(document.body.classList.contains('sidebar-collapsed')).toBe(false)
      expect(requestedUrls).toEqual([])
    } finally {
      happySettings.disableIframePageLoading = previousIframeLoading
      happySettings.fetch.interceptor = previousInterceptor
      document.body.classList.remove('sidebar-collapsed')
      await act(async () => root.unmount())
      host.remove()
    }
  })
  it('keeps approved additive pages visible beside the adopted application with independent highlighting', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
    const builtins = registerBuiltinHomeEntries()
    const entry = (id: string, titleKey = id) => ({
      id,
      titleKey,
      icon: 'file',
      order: 40,
      placement: 'primary' as const,
      component: () => null,
    })
    const cleanups = [
      builtins,
      reserveHomeEntry('one', entry('one-home'), 'acme/one'),
      reserveHomeEntry('two', entry('two-home'), 'acme/two'),
      reserveHomeEntry('two-shared', entry('shared', 'two.shared'), 'acme/two'),
      reserveHomeEntry('ordinary', entry('ordinary'), 'acme/tool'),
      homeEntries.registerAdditive(
        'acme/additive',
        entry('schedules'),
        { owner: 'web:additive', approvedAt: '2026-12-08T00:00:00Z', index: 0 },
        () => {},
      ),
      homeEntries.registerAdditive(
        'acme/additive',
        entry('shared', 'additive.shared'),
        { owner: 'web:additive', approvedAt: '2026-12-08T00:00:00Z', index: 1 },
        () => {},
      ),
      homeEntries.registerAdditive(
        'acme/two',
        entry('two-extra'),
        { owner: 'web:two-extra', approvedAt: '2026-12-08T01:00:00Z', index: 0 },
        () => {},
      ),
    ]
    const host = document.body.appendChild(document.createElement('div')),
      root = createRoot(host)
    const candidates = ['one', 'two'].map((id) => ({
      packageId: `acme/${id}`,
      applicationId: id,
      version: '1.0.0',
      available: true,
    }))
    const adopt = (id: string | undefined) =>
      applicationIdentity.set({
        revision: 1,
        candidates,
        assets: {},
        status: id ? 'active' : 'host',
        selection: id
          ? {
              packageId: `acme/${id}`,
              applicationId: id,
              integrity: 'v1',
              declarationDigest: 'a'.repeat(64),
              consentDigest: 'b'.repeat(64),
              bindingDigest: 'c'.repeat(64),
            }
          : null,
        effective:
          id === 'two'
            ? {
                id,
                presentation: {
                  navigation: {
                    entries: ['acme/two#two-home', 'acme/two#shared', 'acme/additive#shared'],
                    hideBuiltin: ['automation', 'schedules'] as ('automation' | 'schedules')[],
                  },
                },
              }
            : id
              ? { id, presentation: { navigation: { entries: [`acme/${id}#${id}-home`] } } }
              : null,
      })
    try {
      await act(async () => {
        adopt('two')
        root.render(createElement(HomeEntriesNav, { t: enT }))
      })
      const nav = host.querySelector<HTMLElement>('[data-testid="home-entries"]')
      if (!nav) throw new Error('home entries nav missing')
      expect(nav.classList.contains('home-entries--additive')).toBe(false)
      expect(host.querySelector('[data-testid="home-entry-two-home"]')).toBeTruthy()
      expect(host.querySelector('[data-testid="home-entry-one-home"]')).toBeNull()
      expect(host.querySelector('[data-testid="home-entry-ordinary"]')).toBeTruthy()
      expect(host.querySelector('[data-testid="home-entry-automation"]')).toBeNull()
      expect(host.querySelector('[data-testid="home-entry-schedules"]')).toBeTruthy()
      expect(host.querySelector('[data-testid="home-entry-two-extra"]')).toBeNull()
      expect(
        Array.from(nav.querySelectorAll<HTMLButtonElement>('button'), (button) => button.dataset.testid),
      ).toEqual([
        'home-entry-two-home',
        'home-entry-shared',
        'home-entry-plugins',
        'home-entry-agents',
        'home-entry-mhs',
        'home-entry-ordinary',
        'home-entry-rsi',
        'home-entry-schedules',
        'home-entry-shared',
      ])

      const sharedButtons = Array.from(
        nav.querySelectorAll<HTMLButtonElement>('[data-testid="home-entry-shared"]'),
      )
      expect(sharedButtons).toHaveLength(2)
      const [adoptedShared, additiveShared] = sharedButtons
      if (!adoptedShared || !additiveShared) throw new Error('shared entry buttons missing')
      await act(async () => fireEvent.click(adoptedShared))
      expect(homeNavigation.getSnapshot()?.pageRef).toBe('acme/two#shared')
      expect(activeHomeEntry()?.titleKey).toBe('two.shared')
      expect(adoptedShared.getAttribute('aria-current')).toBe('page')
      expect(additiveShared.getAttribute('aria-current')).toBeNull()

      await act(async () => fireEvent.click(additiveShared))
      expect(homeNavigation.getSnapshot()?.pageRef).toBe('acme/additive#shared')
      expect(activeHomeEntry()?.titleKey).toBe('additive.shared')
      expect(adoptedShared.getAttribute('aria-current')).toBeNull()
      expect(additiveShared.getAttribute('aria-current')).toBe('page')

      expect(resolveHomeEntry('acme/additive#schedules')).toBeTruthy()
      expect(resolveHomeEntry('acme/one#one-home')).toBeTruthy()
      homeNavigation.openRef('acme/one#one-home')
      expect(activeHomeEntry()?.id).toBe('one-home')

      await act(async () => adopt('one'))
      expect(nav.classList.contains('home-entries--additive')).toBe(false)
      expect(host.querySelector('[data-testid="home-entry-one-home"]')).toBeTruthy()
      expect(host.querySelector('[data-testid="home-entry-two-home"]')).toBeNull()
      expect(host.querySelector('[data-testid="home-entry-schedules"]')).toBeTruthy()
      expect(host.querySelector('[data-testid="home-entry-two-extra"]')).toBeTruthy()

      await act(async () => adopt(undefined))
      expect(nav.classList.contains('home-entries--additive')).toBe(true)
      expect(host.querySelector('[data-testid="home-entry-one-home"]')).toBeNull()
      expect(host.querySelector('[data-testid="home-entry-two-home"]')).toBeNull()
      expect(host.querySelector('[data-testid="home-entry-plugins"]')).toBeTruthy()
      expect(host.querySelector('[data-testid="home-entry-agents"]')).toBeTruthy()
      expect(host.querySelector('[data-testid="home-entry-schedules"]')).toBeTruthy()
    } finally {
      await act(async () => {
        root.unmount()
        for (const off of cleanups.reverse()) off()
      })
      host.remove()
    }
  })
  it('loads a selected page and forwards the current context after it becomes available', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
    let ready: ((value: { default: import('@agnes/web-client').HomeEntry['component'] }) => void) | undefined
    const Page = deferHomePage(
      () =>
        new Promise((resolve) => {
          ready = resolve
        }),
    )
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    try {
      expect(ready).toBeUndefined()
      await act(async () => root.render(createElement(Page, { context: { t: enT, data: {} } })))
      expect(host.textContent).toBe('')
      await act(async () =>
        ready?.({ default: ({ context }) => createElement('p', null, context.t('home.entry.plugins')) }),
      )
      expect(host.textContent).toBe(enT('home.entry.plugins'))
      await act(async () => root.render(createElement(Page, { context: { t: zhT, data: {} } })))
      expect(host.textContent).toBe(zhT('home.entry.plugins'))
    } finally {
      await act(async () => root.unmount())
      host.remove()
    }
  })
  it.each(['en', 'zh-CN'] as const)(
    'renders declared primary navigation beside built-ins before loading code in %s',
    async (language) => {
      Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
      const ctx = new Context(),
        locale = zhLocaleService(ctx)
      locale.setLocale(language)
      const importer = vi.fn(async () => {
        throw new Error('must remain lazy')
      })
      const module: ReadyClientModule = {
        packageId: 'acme/console',
        rowId: 'web:acme/console',
        revision: 'v1',
        documentAdmission: {
          kind: 'approved-presentation',
          bindingDigest: 'd'.repeat(64),
          presentationRevision: 1,
        },
        contentDigest: `sha256-${'c'.repeat(64)}`,
        entryUrl: '/console.js',
        styleUrls: [],
        slots: [],
        extIds: [],
        binding: {
          owner: 'web:acme/console',
          packageId: 'acme/console',
          integrity: 'v1',
          profileId: 'test',
          activationId: 'current',
          lifetime: 'profile',
          availability: 'active',
        },
        homeEntries: [
          {
            id: 'console',
            placement: 'primary',
            navigation: { title: 'Console', titles: { 'zh-CN': '控制台' }, icon: 'not-declared', order: 40 },
          },
        ],
      }
      let modules = [module]
      const reconciler = createReconciler({
        ctx,
        locale,
        importer,
        source: { list: async () => ({ revision: 'v1', modules, statuses: [] }) },
      })
      dispose = registerBuiltinHomeEntries()
      const host = document.body.appendChild(document.createElement('div')),
        root = createRoot(host)
      try {
        await act(async () => {
          await reconciler.reconcileNow()
          root.render(createElement(HomeEntriesNav, { t: (key, vars) => locale.t(key, vars) }))
        })
        for (const id of ['plugins', 'agents', 'automation', 'mhs', 'rsi', 'console'])
          expect(host.querySelector(`[data-testid="home-entry-${id}"]`)).toBeTruthy()
        expect(host.querySelector('[data-testid="home-entry-console"]')?.textContent).toBe(
          language === 'zh-CN' ? '控制台' : 'Console',
        )
        expect(host.querySelector('[data-testid="home-entry-console"] svg')?.innerHTML).toContain('M14 2v5')
        expect(importer).not.toHaveBeenCalled()
        await act(async () => {
          applicationIdentity.set({
            revision: 1,
            selection: null,
            status: 'active',
            assets: {},
            candidates: [],
            effective: {
              id: 'console',
              presentation: {
                navigation: {
                  entries: ['acme/console#console'],
                  hideBuiltin: ['plugins'],
                },
              },
            },
          })
        })
        expect(
          [...host.querySelectorAll('[data-testid^="home-entry-"]')].map((node) =>
            node.getAttribute('data-testid'),
          ),
        ).toEqual([
          'home-entry-console',
          'home-entry-agents',
          'home-entry-automation',
          'home-entry-mhs',
          'home-entry-rsi',
        ])
        expect(host.querySelector('[data-testid="home-entry-plugins"]')).toBeNull()
        await act(async () => applicationIdentity.set(undefined))
        expect(
          [...host.querySelectorAll('[data-testid^="home-entry-"]')].map((node) =>
            node.getAttribute('data-testid'),
          ),
        ).toEqual([
          'home-entry-plugins',
          'home-entry-agents',
          'home-entry-automation',
          'home-entry-console',
          'home-entry-mhs',
          'home-entry-rsi',
        ])
        modules = []
        await act(async () => {
          await reconciler.invalidate()
        })
        expect(host.querySelector('[data-testid="home-entry-console"]')).toBeNull()
        modules = [module]
        await act(async () => {
          await reconciler.invalidate()
        })
        expect(host.querySelector('[data-testid="home-entry-console"]')).toBeTruthy()
        expect(importer).not.toHaveBeenCalled()
        await act(async () => {
          applicationIdentity.set({
            revision: 1,
            status: 'active',
            selection: null,
            candidates: [],
            assets: {},
            effective: {
              id: 'a',
              presentation: {
                home: 'acme/console#console',
                navigation: { entries: ['acme/console#console'] },
              },
            },
          })
          openApplicationHome()
        })
        expect(homeNavigation.getSnapshot()?.pageRef).toBe('acme/console#console')
        await waitFor(() => expect(reconciler.snapshot().get('web:acme/console')?.phase).toBe('failed'))
        expect(resolveHomeEntry('acme/console#console')).toBeUndefined()
        const foreign = () => null
        const removeForeign = reserveHomeEntry(
          'foreign',
          { id: 'console', placement: 'primary', titleKey: 'B', icon: 'cpu', order: 40, component: foreign },
          'b',
        )
        try {
          expect(homeEntries.get('console')?.component).toBe(foreign)
          expect(activeHomeEntry()).toBeUndefined()
          await waitFor(() =>
            expect(host.querySelector('[data-testid^="home-entry-"]')?.getAttribute('data-testid')).toBe(
              'home-entry-plugins',
            ),
          )
          const ordinary = host.querySelector('[data-testid="home-entry-console"]')
          expect(ordinary?.getAttribute('aria-current')).toBeNull()
          if (!ordinary) throw new Error('ordinary page missing')
          await act(async () => {
            fireEvent.click(ordinary)
          })
          expect(homeNavigation.getSnapshot()?.pageRef).toBeUndefined()
          expect(activeHomeEntry()?.component).toBe(foreign)
          homeNavigation.close()
          openApplicationHome()
          expect(homeNavigation.getSnapshot()).toBeUndefined()
          expect(resolveHomeEntry('b#console')?.component).toBe(foreign)
        } finally {
          removeForeign()
        }
      } finally {
        await act(async () => {
          root.unmount()
          await ctx.fiber.dispose()
        })
        host.remove()
      }
    },
  )

  it('appends package-qualified entries in approval and review order without an overflow menu', async () => {
    dispose = registerBuiltinHomeEntries()
    const stopConditional = homeEntries.register({
      id: 'pending-input',
      order: 60,
      titleKey: 'Pending input',
      icon: 'file',
      placement: 'primary',
      component: () => null,
    })
    const approvals = [
      ['third', '@test/later', '2026-12-08T01:00:00Z', 0],
      ['second', '@test/earlier', '2026-12-08T00:00:00Z', 1],
      ['first', '@test/earlier', '2026-12-08T00:00:00Z', 0],
    ] as const
    const stops = approvals.map(([id, pkg, time, index]) =>
      homeEntries.registerAdditive(
        pkg,
        {
          id,
          order: -100,
          titleKey: id,
          icon: 'file',
          component: () => null,
        },
        { owner: `web:${pkg}`, approvedAt: time, index },
        () => {},
      ),
    )
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    try {
      await act(async () => root.render(createElement(HomeEntriesNav, { t: enT })))
      const nav = host.querySelector<HTMLElement>('nav')!
      expect(
        Array.from(nav.querySelectorAll<HTMLButtonElement>('button'), (entry) => entry.dataset.testid),
      ).toEqual([
        'home-entry-plugins',
        'home-entry-agents',
        'home-entry-automation',
        'home-entry-mhs',
        'home-entry-rsi',
        'home-entry-pending-input',
        'home-entry-first',
        'home-entry-second',
        'home-entry-third',
      ])
      nav.scrollTop = 36
      await act(async () => fireEvent.click(nav.querySelector('[data-testid="home-entry-third"]')!))
      expect(homeNavigation.getSnapshot()?.pageRef).toBe('@test/later#third')
      expect(nav.scrollTop).toBe(36)
      expect(nav.querySelector('[aria-current="page"]')?.getAttribute('data-testid')).toBe('home-entry-third')
    } finally {
      await act(async () => root.unmount())
      host.remove()
      stopConditional()
      for (const stop of stops) stop()
    }
  })
})
