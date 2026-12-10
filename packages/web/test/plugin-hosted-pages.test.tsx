/** @vitest-environment happy-dom */

import { type PackagePreview, validatePackageAdminData } from '@agnes/protocol'
import { pluginAdminLocaleCatalog } from '@agnes/web-admin/admin/plugins/locales/admin'
import * as ui from '@agnes/web-ui'
import { createDocumentLocaleSource, PushStack, searchParamRoute, UiLocaleProvider } from '@agnes/web-ui'
import { act, createElement, Fragment } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { PluginView } from '../src/pages/plugins/admin-view.js'
import { type HostedOpen, HostedPage, useHostedDialog } from '../src/pages/plugins/hosted-pages.js'
import { InstallReviewPage } from '../src/pages/plugins/install-page.js'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

let root: Root | undefined
beforeEach(() => {
  history.replaceState(null, '', '/?page=plugins')
})
afterEach(async () => {
  await act(async () => root?.unmount())
  root = undefined
  document.body.replaceChildren()
})

/** A controller's host, kept outside the page the way the workbench keeps it. */
function controllerHost(id: string, onCancel: (host: HTMLDialogElement) => void) {
  const host = document.createElement('dialog')
  host.id = id
  host.addEventListener('cancel', (event) => {
    event.preventDefault()
    onCancel(host)
  })
  const shell = document.createElement('div')
  shell.id = `${id}-shell`
  shell.append(host)
  document.body.append(shell)
  return host
}

const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)))
const view = () => new URL(location.href).searchParams.get('view')

function Pages({
  open,
  formOpen = () => 'opened',
}: {
  open(segment: string): HostedOpen
  formOpen?(): HostedOpen
}) {
  const detail = useHostedDialog({
    id: 'detail',
    returnFocus: () => document.getElementById('list'),
    ready: 0,
    owns: (segment) => segment.startsWith('item:'),
    pageOf: (host) => `item:${host.dataset.item}`,
    open,
  })
  const form = useHostedDialog({
    id: 'form',
    ready: 0,
    owns: (segment) => segment === 'add',
    pageOf: () => 'add',
    open: formOpen,
  })
  return createElement(
    Fragment,
    null,
    createElement(HostedPage, { segment: 'add', host: form, title: 'Add' }),
    ['item:a', 'item:b'].map((segment) =>
      createElement(HostedPage, { key: segment, segment, host: detail, title: segment }),
    ),
  )
}

async function mount(open: (segment: string) => HostedOpen = () => 'opened') {
  const host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  await act(async () =>
    root?.render(
      createElement(
        PushStack,
        { rootTitle: 'Plugins', route: searchParamRoute('view') },
        createElement('button', { id: 'list', type: 'button' }, 'Open item'),
        createElement(Pages, { open }),
      ),
    ),
  )
  await settle()
}

it('shows an opened detail as a page with 返回 and its address, and 返回 closes it the way Escape does', async () => {
  const closed = vi.fn((host: HTMLDialogElement) => host.close())
  const detail = controllerHost('detail', closed)
  await mount()
  expect(detail.dataset.presentation).toBe('page')
  detail.dataset.item = 'a'
  await act(async () => detail.show())
  await settle()
  expect(view()).toBe('item:a')
  // The host sits in the page's body while the page is open, and the list is hidden under it.
  expect(document.querySelector('[data-testid="push-page-item:a"]')?.contains(detail)).toBe(true)
  expect(document.getElementById('list')?.closest('[hidden]')).not.toBeNull()
  expect(document.querySelector('[data-testid="push-header"]')?.textContent).toContain('Plugins')
  await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="push-back"]')?.click())
  await settle()
  await settle()
  expect(closed).toHaveBeenCalledOnce()
  expect(detail.open).toBe(false)
  expect(document.activeElement).toBe(document.getElementById('list'))
  expect(view()).toBeNull()
  // Back where the controller keeps it once its page has gone.
  expect(document.getElementById('detail-shell')?.contains(detail)).toBe(true)
})

it('leaves the page when the controller closes its detail, and when the browser goes back', async () => {
  const detail = controllerHost('detail', (host) => host.close())
  await mount()
  detail.dataset.item = 'a'
  await act(async () => detail.show())
  await settle()
  expect(view()).toBe('item:a')
  await act(async () => detail.close())
  await settle()
  await settle()
  expect(view()).toBeNull()
  expect(document.querySelector('[data-testid="push-page-item:a"]')).toBeNull()
  expect(document.activeElement).toBe(document.getElementById('list'))
  // Completing the controller flow keeps its parent page and leaves no finished detail ahead.
  await act(async () => history.forward())
  await settle()
  await settle()
  expect(new URL(location.href).searchParams.get('page')).toBe('plugins')
  expect(view()).toBeNull()
  expect(detail.open).toBe(false)

  await act(async () => detail.show())
  await settle()
  expect(view()).toBe('item:a')
  await act(async () => {
    const popped = new Promise((resolve) => window.addEventListener('popstate', resolve, { once: true }))
    history.back()
    await popped
  })
  await settle()
  await settle()
  expect(detail.open).toBe(false)
  expect(view()).toBeNull()
})

it('asks the controller to open what a link names, and leaves a page whose item is gone', async () => {
  const detail = controllerHost('detail', (host) => host.close())
  history.replaceState(null, '', '/?page=plugins&view=item%3Ab')
  let found = true
  const open = vi.fn((segment: string): HostedOpen => {
    if (!found) return 'missing'
    detail.dataset.item = segment.slice('item:'.length)
    detail.show()
    return 'opened'
  })
  await mount(open)
  expect(open).toHaveBeenCalledWith('item:b')
  expect(detail.open).toBe(true)
  expect(view()).toBe('item:b')
  // The page's title keeps focus, not the host that opened under it.
  expect(document.activeElement?.tagName).toBe('H2')
  await act(async () => root?.unmount())
  root = undefined
  detail.close()

  found = false
  history.replaceState(null, '', '/?page=plugins&view=item%3Agone')
  await mount(open)
  await settle()
  expect(detail.open).toBe(false)
  expect(view()).toBeNull()
  expect(document.querySelector('[data-testid="push-page-item:gone"]')).toBeNull()
})

it('lets a form give way to the detail it produced: back then leaves the flow', async () => {
  const form = controllerHost('form', (host) => host.close())
  const detail = controllerHost('detail', (host) => host.close())
  await mount()
  await act(async () => form.show())
  await settle()
  expect(view()).toBe('add')
  const depth = history.length
  // The controller closes the form and opens the detail in the same turn.
  await act(async () => {
    form.close()
    detail.dataset.item = 'a'
    detail.show()
  })
  await settle()
  await settle()
  expect(view()).toBe('item:a')
  expect(history.length).toBe(depth)
  expect(document.querySelector('[data-testid="push-page-add"]')).toBeNull()
})

it('keeps a completed check until its review route commits, then respects a real back step', async () => {
  const cancelReview = vi.fn()
  const navigation = {
    stack: ['add-plugin'],
    open: vi.fn(),
    replace: vi.fn(),
    back: vi.fn(),
    backTo: vi.fn(),
    finish: vi.fn(),
    reset: vi.fn(),
  }
  const readNavigation = vi.spyOn(ui, 'usePushStack').mockImplementation(() => ({ ...navigation }))
  const view = {
    state: { loading: false },
    review: { preview: { id: '@fixture/checked', source: { type: 'file' } }, mode: 'install' },
    t: (key: string) => key,
    cancelReview,
  } as unknown as PluginView
  root = createRoot(document.body.appendChild(document.createElement('div')))
  const render = () => act(async () => root?.render(createElement(InstallReviewPage, { view })))
  try {
    await render()
    // A controller update can arrive while React still exposes the preceding route snapshot.
    navigation.stack = ['add-plugin']
    await render()
    expect(cancelReview).not.toHaveBeenCalled()
    expect(navigation.replace).toHaveBeenCalledWith('install:@fixture/checked')
    navigation.stack = ['install:@fixture/checked']
    await render()
    expect(cancelReview).not.toHaveBeenCalled()
    navigation.stack = []
    await render()
    expect(cancelReview).toHaveBeenCalledOnce()
  } finally {
    await act(async () => root?.unmount())
    root = undefined
    readNavigation.mockRestore()
  }
})

it.each(['en', 'zh-CN'] as const)(
  'keeps header, source card, permission footnote and technical details consistent with Host evidence on InstallReviewPage (%s)',
  async (locale) => {
    document.documentElement.lang = locale
    const localeState = createDocumentLocaleSource({ plugins: pluginAdminLocaleCatalog })
    const t = (key: string, vars?: Readonly<Record<string, string | number>>) =>
      (pluginAdminLocaleCatalog[locale][key] ?? key).replace(/\{([^}]+)\}/g, (match, name: string) =>
        String(vars?.[name] ?? match),
      )
    const pkgSha512 = `sha512-${'A'.repeat(86)}==`
    const provSha512 = `sha512-${'B'.repeat(86)}==`
    const treeSha256 = `sha256-${'c'.repeat(64)}`
    const capHash = 'd'.repeat(64)
    const baseRaw = {
      id: '@acme/superagent',
      version: '1.0.0',
      integrity: pkgSha512,
      capabilityHash: capHash,
      license: 'Apache-2.0',
      provides: ['tool'],
      declaredCapabilities: {},
      contributions: [],
      dependencies: {},
      blockers: [],
      warnings: [],
      capabilityDiff: {
        added: [],
        removed: [],
        runtimeSupportRemoved: [],
        dependenciesAdded: [],
        serviceGrantsAdded: [],
      },
    }
    const validate = (raw: unknown): PackagePreview => {
      const checked = validatePackageAdminData('PackagePreview', raw)
      expect(checked.ok, JSON.stringify(checked)).toBe(true)
      return checked.ok ? (checked.value as PackagePreview) : (raw as PackagePreview)
    }

    const renderPage = async (previewData: PackagePreview) => {
      history.replaceState(null, '', '/?page=plugins')
      const viewState = {
        state: { loading: false },
        review: {
          preview: previewData,
          mode: 'install' as const,
          current: undefined,
          combined: false,
          enables: true,
          enableAfter: true,
          busy: false,
          error: undefined,
        },
        t,
        cancelReview: vi.fn(),
        confirmReview: vi.fn(),
        reviewDependents: vi.fn(),
      } as unknown as PluginView
      const host = document.body.appendChild(document.createElement('div'))
      root = createRoot(host)
      await act(async () =>
        root?.render(
          createElement(
            UiLocaleProvider,
            { source: localeState.source },
            createElement(
              PushStack,
              { rootTitle: locale === 'zh-CN' ? '插件' : 'Plugins', route: searchParamRoute('view') },
              createElement(InstallReviewPage, { view: viewState }),
            ),
          ),
        ),
      )
      await settle()
      const techBtn = host.querySelector<HTMLButtonElement>('[data-testid="install-review-technical"] button')
      if (techBtn?.getAttribute('aria-expanded') === 'false') {
        await act(async () => techBtn.click())
      }
      return host
    }

    const cleanup = async () => {
      await act(async () => root?.unmount())
      root = undefined
      document.body.replaceChildren()
    }

    try {
      // 1. Anti-example 1: file:./bundled-plugins/superagent WITHOUT bundledOrigin -> Local everywhere + full ref intact.
      const unverifiedBundled = validate({
        ...baseRaw,
        source: { type: 'file', ref: 'file:./bundled-plugins/superagent' },
        provenance: {
          source: { type: 'file', ref: 'file:./bundled-plugins/superagent' },
          integrity: pkgSha512,
          signatureVerified: false,
        },
      })
      let host = await renderPage(unverifiedBundled)
      const meta1 = host.querySelector('[data-testid="install-review-meta"]')?.textContent ?? ''
      const source1 = host.querySelector('[data-testid="install-review-source"]')?.textContent ?? ''
      const tech1 = host.querySelector('[data-testid="install-review-technical"]')?.textContent ?? ''
      const full1 = host.textContent ?? ''
      expect(meta1).toContain(locale === 'zh-CN' ? '本地' : 'Local')
      expect(meta1).not.toContain(locale === 'zh-CN' ? '内置' : 'Built in')
      expect(source1).toContain(locale === 'zh-CN' ? '本地 · superagent' : 'Local · superagent')
      expect(source1).not.toContain(t('review.bundled'))
      expect(full1).toContain(t('capability.local'))
      expect(full1).not.toContain(t('capability.builtin'))
      expect(tech1).toContain(
        locale === 'zh-CN'
          ? '本地文件 · file:./bundled-plugins/superagent'
          : 'Local file · file:./bundled-plugins/superagent',
      )
      expect(tech1).not.toContain(locale === 'zh-CN' ? '内置插件' : 'Built-in plugin')
      await cleanup()

      // 2. Anti-example 2: Verified official-ed25519 vs npm-sigstore with neutral publisher 'Acme Research' and rows-only presentation.
      const verifiedOfficial = validate({
        ...baseRaw,
        source: { type: 'npm', ref: 'npm:@acme/official@1.2.0' },
        presentation: { rows: [{ id: 'ext:acme/official/main', settings: false }] },
        provenance: {
          source: { type: 'npm', ref: 'npm:@acme/official@1.2.0' },
          integrity: provSha512,
          treeIntegrity: treeSha256,
          signatureVerified: true,
          verification: 'official-ed25519',
          publisher: 'Acme Research',
        },
      })
      host = await renderPage(verifiedOfficial)
      const meta2 = host.querySelector('[data-testid="install-review-meta"]')?.textContent ?? ''
      const source2 = host.querySelector('[data-testid="install-review-source"]')?.textContent ?? ''
      const tech2 = host.querySelector('[data-testid="install-review-technical"]')?.textContent ?? ''
      const full2 = host.textContent ?? ''
      expect(meta2).toContain(locale === 'zh-CN' ? '官方' : 'Official')
      expect(meta2).not.toContain(locale === 'zh-CN' ? '社区' : 'Community')
      expect(source2).toContain(
        locale === 'zh-CN' ? '官方 · npm:@acme/official@1.2.0' : 'Official · npm:@acme/official@1.2.0',
      )
      expect(source2).not.toContain(locale === 'zh-CN' ? '社区' : 'Community')
      expect(full2).toContain(t('capability.official'))
      expect(full2).not.toContain(t('capability.community'))
      expect(tech2).toContain('npm:@acme/official@1.2.0')
      expect(tech2).toContain('Acme Research')
      expect(tech2).toContain(locale === 'zh-CN' ? '已验证 · 官方签名' : 'Verified · official signature')
      const copiedOfficial = [...host.querySelectorAll('.agh-copy-value pre')].map((n) => n.textContent)
      expect(copiedOfficial).toEqual([pkgSha512, provSha512, treeSha256, capHash])
      await cleanup()

      // 2b. P2-C control: identical neutral publisher 'Acme Research' with npm-sigstore clearly differs in technical details.
      const verifiedSigstore = validate({
        ...baseRaw,
        source: { type: 'npm', ref: 'npm:@acme/official@1.2.0' },
        presentation: { rows: [] },
        provenance: {
          source: { type: 'npm', ref: 'npm:@acme/official@1.2.0' },
          integrity: pkgSha512,
          signatureVerified: true,
          verification: 'npm-sigstore',
          publisher: 'Acme Research',
        },
      })
      host = await renderPage(verifiedSigstore)
      const techSigstore = host.querySelector('[data-testid="install-review-technical"]')?.textContent ?? ''
      expect(techSigstore).toContain('npm:@acme/official@1.2.0')
      expect(techSigstore).toContain('Acme Research')
      expect(techSigstore).toContain(locale === 'zh-CN' ? '已验证 · npm-sigstore' : 'Verified · npm-sigstore')
      expect(techSigstore).not.toContain(locale === 'zh-CN' ? '官方签名' : 'official signature')
      await cleanup()

      // 3. Control: Host-proven bundledOrigin -> Built-in everywhere + full ref intact in technical details.
      const provenBundled = validate({
        ...baseRaw,
        source: { type: 'file', ref: 'file:./bundled-plugins/superagent' },
        bundledOrigin: { ownerApplication: true },
        provenance: {
          source: { type: 'file', ref: 'file:./bundled-plugins/superagent' },
          integrity: pkgSha512,
          signatureVerified: false,
        },
      })
      host = await renderPage(provenBundled)
      const meta3 = host.querySelector('[data-testid="install-review-meta"]')?.textContent ?? ''
      const source3 = host.querySelector('[data-testid="install-review-source"]')?.textContent ?? ''
      const tech3 = host.querySelector('[data-testid="install-review-technical"]')?.textContent ?? ''
      const full3 = host.textContent ?? ''
      expect(meta3).toContain(locale === 'zh-CN' ? '内置' : 'Built in')
      expect(source3).toContain(`${t('review.bundled')} · superagent`)
      expect(full3).toContain(t('capability.builtin'))
      expect(tech3).toContain(
        locale === 'zh-CN'
          ? '内置插件 · file:./bundled-plugins/superagent'
          : 'Built-in plugin · file:./bundled-plugins/superagent',
      )
      await cleanup()

      // 4. P2-D: Mismatched requested npm source vs recorded local provenance source separates roles without pasting 'Local' onto npm ref.
      const mismatchedSources = validate({
        ...baseRaw,
        source: { type: 'npm', ref: 'npm:@acme/demo@1.2.0' },
        provenance: {
          source: { type: 'file', ref: 'file:./recorded/source' },
          resolvedLocation: '/different/checkout',
          integrity: provSha512,
          signatureVerified: false,
        },
      })
      host = await renderPage(mismatchedSources)
      const source4 = host.querySelector('[data-testid="install-review-source"]')?.textContent ?? ''
      expect(source4).not.toContain(
        locale === 'zh-CN' ? '本地 · npm:@acme/demo@1.2.0' : 'Local · npm:@acme/demo@1.2.0',
      )
      expect(source4).toContain(t('review.requestedSource'))
      expect(source4).toContain(
        locale === 'zh-CN' ? '社区 · npm:@acme/demo@1.2.0' : 'Community · npm:@acme/demo@1.2.0',
      )
      expect(source4).toContain(t('provenance.recordedSource'))
      expect(source4).toContain(
        locale === 'zh-CN' ? '本地文件 · file:./recorded/source' : 'Local file · file:./recorded/source',
      )
      await cleanup()

      // 4b. P2-D reverse mismatch: requested local file vs recorded npm source keeps local label on local ref and npm on recorded ref.
      const reverseMismatch = validate({
        ...baseRaw,
        source: { type: 'file', ref: 'file:./local/demo' },
        provenance: {
          source: { type: 'npm', ref: 'npm:@upstream/demo@1.2.3' },
          integrity: provSha512,
          signatureVerified: false,
        },
      })
      host = await renderPage(reverseMismatch)
      const source4b = host.querySelector('[data-testid="install-review-source"]')?.textContent ?? ''
      expect(source4b).not.toContain(locale === 'zh-CN' ? '社区 · demo' : 'Community · demo')
      expect(source4b).toContain(t('review.requestedSource'))
      expect(source4b).toContain(locale === 'zh-CN' ? '本地 · demo' : 'Local · demo')
      expect(source4b).toContain(t('provenance.recordedSource'))
      expect(source4b).toContain('npm · npm:@upstream/demo@1.2.3')
      await cleanup()
    } finally {
      localeState.dispose()
      document.documentElement.lang = 'en'
    }
  },
)
