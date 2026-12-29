/** @vitest-environment happy-dom */

import type {
  PackageActivationRequest,
  PackageBlocker,
  PackageCatalogDescriptor,
  PackageCatalogPage,
  PackageInstalledDescriptor,
  PackageOperation,
  PackagePreview,
  PackageSource,
  SkillDescriptor,
} from '@agnes/protocol'
import type { SkillFeedEntry } from '@agnes/resource-control-web/types'
import { PushStack } from '@agnes/web-ui'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CHANNELS_CHANGED, PLUGINS_INVALIDATED } from '../src/pages/channel-model.js'
import type { PluginView } from '../src/pages/plugins/admin-view.js'
import { catalogCategories, groupCatalog } from '../src/pages/plugins/catalog-order.js'
import { inspectSuiteMember } from '../src/pages/plugins/channel-suite-model.js'
import { marketInstallBlocker } from '../src/pages/plugins/community-market.js'
import { marketStorageKey } from '../src/pages/plugins/market-pins.js'
import { marketDisplayName, marketVersion } from '../src/pages/plugins/market-presentation.js'
import { MarketTab } from '../src/pages/plugins/market-tab.js'
import {
  buildInstalledSkillLookup,
  recordMarketSkillVersion,
  skillNeedsUpdate,
} from '../src/pages/plugins/skill-feed-match.js'
import { SkillMarketTab } from '../src/pages/plugins/skill-market-view.js'
import type { useSkillMarket } from '../src/pages/plugins/use-skill-market.js'

afterEach(() => document.body.replaceChildren())

it('keeps the publisher name unless the package ID has an explicit integration title', () => {
  const summary = '团队会议 CLI 接入：查询会议和录制'
  expect(marketDisplayName('@acme/video', summary, 'zh-CN')).toBe('团队会议')
  expect(marketDisplayName('Video Studio', summary, 'zh-CN')).toBe('Video Studio')
  expect(marketDisplayName('@acme/video', '用途：查询会议', 'zh-CN')).toBe('@acme/video')
  expect(marketVersion('v1.0.0')).toBe('v1.0.0')
  expect(marketVersion('1.0.0')).toBe('v1.0.0')
})

describe('skill market catalog ordering', () => {
  it('orders categories deterministically and groups uncategorized items at the end', () => {
    const rows = [
      { id: '1', category: 'development', label: '开发工具' },
      { id: '2', category: 'productivity', label: '办公效率' },
      { id: '3', category: undefined, label: '' },
    ]
    const cats = catalogCategories(
      rows,
      (row) => row.category,
      (row, id) => row.label || id,
    )
    expect(cats.map((c) => c.id)).toEqual(['productivity', 'development'])
    const groups = groupCatalog(rows, cats, (row) => row.category, '其他')
    expect(groups.map((g) => g.key)).toEqual(['productivity', 'development', 'uncategorized'])
  })
})

describe('SkillMarketTab dual-segment market and installed matching', () => {
  const sampleSkill: SkillFeedEntry = {
    id: 'paper-notes',
    name: 'paper-notes',
    nameZh: '论文精读笔记',
    description: 'Read papers',
    descriptionZh: '系统精读论文并生成结构化笔记',
    category: 'education',
    categoryLabel: { en: 'Education', 'zh-CN': '教育科研' },
    version: '2.0',
    source: { type: 'url', ref: 'url:https://agnescode.agnes-ai.com/skills-data-zips/paper-notes.zip' },
  }
  const installedSkill = {
    resourceId: 'skill/user/user-agnes/paper-notes',
    name: 'paper-notes',
    sourceIdentity: { scope: 'user' },
  } as unknown as SkillDescriptor

  it('matches installed skills and detects version updates', () => {
    const lookup = buildInstalledSkillLookup([installedSkill], [sampleSkill])
    expect(lookup(sampleSkill)).toBe(installedSkill)
    recordMarketSkillVersion('paper-notes', '1.0', installedSkill.resourceId)
    expect(skillNeedsUpdate(sampleSkill, installedSkill)).toBe(true)
    recordMarketSkillVersion('paper-notes', '2.0', installedSkill.resourceId)
    expect(skillNeedsUpdate(sampleSkill, installedSkill)).toBe(false)
  })

  it('renders skill market categorized cards and switches to installed panel', async () => {
    const onInstallEntry = vi.fn()
    const skillMarket: ReturnType<typeof useSkillMarket> = {
      state: { entries: [sampleSkill], feedStatus: 'ok', installed: [], loading: false },
      load: vi.fn(async () => undefined),
      installedFor: () => undefined,
    }
    const view = { canEffect: () => true } as unknown as PluginView
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    try {
      await act(async () => {
        root.render(
          createElement(
            PushStack,
            { rootTitle: 'Skills' },
            createElement(SkillMarketTab, {
              segment: 'market',
              skillMarket,
              view,
              t: (k: string) => k,
              onInstallEntry,
              installedPanel: createElement('div', { 'data-testid': 'installed-skills-panel' }),
            }),
          ),
        )
      })
      expect(host.querySelector('[data-testid="skills-segment-toolbar"]')).not.toBeNull()
      expect(host.querySelector('[data-testid="skill-feed-card"]')).not.toBeNull()
      const installBtn = host.querySelector<HTMLButtonElement>('[data-testid="skill-feed-install"]')
      await act(async () => {
        installBtn?.click()
      })
      expect(onInstallEntry).toHaveBeenCalledWith(sampleSkill)

      await act(async () => {
        root.render(
          createElement(
            PushStack,
            { rootTitle: 'Skills' },
            createElement(SkillMarketTab, {
              segment: 'installed',
              skillMarket,
              view,
              t: (k: string) => k,
              onInstallEntry,
              installedPanel: createElement('div', { 'data-testid': 'installed-skills-panel' }),
            }),
          ),
        )
      })
      expect(host.querySelector('[data-testid="installed-skills-panel"]')).not.toBeNull()
    } finally {
      await act(async () => root.unmount())
    }
  })
})

describe('MarketTab logical Channel Suite collection & policy isolation', () => {
  function marketButton(host: HTMLElement, selector: string) {
    const button = host.querySelector<HTMLButtonElement>(selector)
    if (!button) throw new Error(`Missing market button ${selector}`)
    return button
  }
  const channelCatalogEntry = (
    slug: string,
    displayName: string,
    digit: string,
    origin: 'official' | 'third-party' = 'official',
  ): PackageCatalogDescriptor => ({
    id: `@acme/channel-${slug}`,
    version: '1.0.0',
    integrity: `sha256-${digit.repeat(64)}`,
    source: { type: 'npm', ref: `npm:@acme/channel-${slug}@1.0.0` },
    license: 'Apache-2.0',
    provides: ['channel'],
    contributions: [],
    compatibility: 'supported',
    sourceId: 'official-catalog',
    retrievedAt: '2026-12-03T00:00:00.000Z',
    metadata: {
      displayName,
      summary: `Connect ${displayName} bots`,
      description: `${displayName} channel connector`,
    },
    presentation: { origin, rows: [] },
  })

  const makePreview = (
    entry: PackageCatalogDescriptor,
    capabilityHash: string,
    network: string,
    blockers: PackageBlocker[] = [],
  ): PackagePreview => ({
    id: entry.id,
    version: entry.version,
    source: entry.source,
    integrity: entry.integrity,
    license: entry.license,
    provenance: { source: entry.source, integrity: entry.integrity, signatureVerified: true },
    contributions: [],
    capabilityDiff: {
      added: [],
      removed: [],
      runtimeSupportRemoved: [],
      dependenciesAdded: [],
      serviceGrantsAdded: [],
    },
    dependencies: {},
    warnings: [],
    blockers,
    capabilityHash,
    declaredCapabilities: { network: [network], secrets: [`secret://${entry.id}/*`] },
    ...(entry.metadata ? { metadata: entry.metadata } : {}),
    ...(entry.presentation ? { presentation: entry.presentation } : {}),
    provides: ['channel'],
  })

  const makeCompletedOperation = (
    operationId: string,
    operation: PackageOperation['operation'],
    preview?: PackagePreview,
  ): PackageOperation => ({
    operationId,
    profile: 'default',
    operation,
    state: 'completed',
    progress: 100,
    startedAt: '2026-12-03T00:00:00.000Z',
    updatedAt: '2026-12-03T00:00:01.000Z',
    ...(preview ? { preview } : {}),
  })

  function createMarketHarness(options: {
    catalog?: PackageCatalogDescriptor[]
    installed?: PackageInstalledDescriptor[]
    community?: PackageCatalogPage['communityIndex']
    kind?: '' | 'channel' | 'tool'
    previewsBySourceRef?: Record<string, PackagePreview>
  }) {
    const ops = new Map<string, PackageOperation>()
    let seq = 0
    const nextOp = (operation: PackageOperation['operation'], preview?: PackagePreview) => {
      const operationId = `op-${++seq}`
      ops.set(operationId, makeCompletedOperation(operationId, operation, preview))
      return { operationId, state: 'received' as const }
    }
    const api = {
      catalog: vi.fn(async () => ({ items: options.catalog ?? [], nextCursor: null })),
      inspect: vi.fn(async (source: PackageSource) => {
        const preview = options.previewsBySourceRef?.[source.ref]
        if (!preview) throw new Error(`Missing mock preview for ${source.ref}`)
        return nextOp('inspect', preview)
      }),
      install: vi.fn(async (_source: PackageSource, _expectedIntegrity: string) => nextOp('install')),
      update: vi.fn(
        async (
          _id: string,
          _source: PackageSource,
          _expectedIntegrity: string,
          _activation?: PackageActivationRequest,
        ) => nextOp('update'),
      ),
      trust: vi.fn(async (_id: string, _expectedIntegrity: string, _capabilityHash: string) =>
        nextOp('trust'),
      ),
      enable: vi.fn(async (_id: string) => nextOp('enable')),
      operation: vi.fn(async (operationId: string) => {
        const op = ops.get(operationId)
        if (!op) throw new Error(`Unknown operation ${operationId}`)
        return op
      }),
    }
    const refresh = vi.fn(async () => undefined)
    const inspectView = vi.fn(async () => undefined)
    const view = {
      state: {
        catalog: options.catalog ?? [],
        installed: options.installed ?? [],
        community: options.community,
        communityVersion: options.community ? 3 : undefined,
        communityReadFailed: false,
        inventoryAuthoritative: true,
        loading: false,
        nextCursor: null,
        connection: 'connected',
      },
      api,
      refreshCommunity: vi.fn(async () => undefined),
      refresh,
      tab: 'discover',
      query: '',
      queryRaw: '',
      kind: options.kind ?? '',
      t: (key: string) => key,
      purposeText: (key: string) => key,
      render: vi.fn(),
      can: () => true,
      canEffect: () => true,
      reviewedUpdateActivation: () => undefined,
      inspecting: () => false,
      inspectFailure: () => undefined,
      primaryAction: () => ({ disabled: false, run: () => undefined }),
      loadCatalog: vi.fn(async () => undefined),
      inspect: inspectView,
      selectItem: vi.fn(),
    } as unknown as PluginView
    return { view, api, refresh, inspectView }
  }

  it('distinguishes a catalog read from a denied install with an authoritative inventory', () => {
    const { view } = createMarketHarness({})
    const t = (key: string) => key
    const blocked = { ...view, canEffect: () => false } as PluginView
    view.state.loading = true
    expect(marketInstallBlocker(blocked, t)).toBe('market.loading')
    view.state.connection = 'forbidden'
    expect(marketInstallBlocker(blocked, t)).toBe('add.forbidden')
    view.state.connection = 'connected'
    view.state.loading = false
    expect(marketInstallBlocker(blocked, t)).toBe('add.forbidden')
    expect(marketInstallBlocker(view, t)).toBeUndefined()
    view.state.inventoryAuthoritative = false
    expect(marketInstallBlocker(blocked, t)).toBe('market.inventoryFailed')
  })

  it('isolates favorites by source, backend, profile and auth scope without pruning absent packages', async () => {
    const item = channelCatalogEntry('pinned', 'Example', '2')
    const local = {
      ...item,
      source: { type: 'file', ref: 'file:./other' },
      presentation: { origin: 'local-source', rows: [] },
    } satisfies PackageCatalogDescriptor
    const { view } = createMarketHarness({ catalog: [item, local] })
    const scope = {
      clientId: 'test',
      authScope: 'owner',
      profile: 'main',
      permissions: ['packages.read'] as const,
      readOnly: true,
    }
    view.state.connection = 'loading'
    view.state.loading = true
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    const render = () => act(async () => root.render(createElement(MarketTab, { view, t: (key) => key })))
    const favorites = () => marketButton(host, '[data-testid="market-favorites"]')
    const gallery = () => host.querySelector('[data-testid="market-list"]')
    const pin = (source: string) => marketButton(host, `[data-market-pin="${source}:${item.id}"]`)
    const url = location.href
    try {
      await render()
      expect(host.querySelector('.plugin-source-filter')).toBeNull()
      expect(host.textContent).toContain('market.loading')
      view.state.context = scope
      view.state.connection = 'connected'
      view.state.loading = false
      await render()
      expect(host.querySelector('.plugin-source-filter')).not.toBeNull()
      expect(host.querySelectorAll('[data-testid="market-card"]')).toHaveLength(2)
      expect(host.querySelectorAll('[data-testid="market-card"] img[alt]')).toHaveLength(2)
      await act(async () => pin('official').click())
      expect(pin('official').getAttribute('aria-pressed')).toBe('true')
      expect(pin('local').getAttribute('aria-pressed')).toBe('false')
      expect(document.activeElement).toBe(pin('official'))
      expect(gallery()?.querySelectorAll('article')).toHaveLength(2)
      expect(gallery()?.querySelector('article [data-market-pin]')).toBe(pin('official'))
      expect(favorites().textContent).toContain('(1)')
      await act(async () => favorites().click())
      expect(gallery()?.querySelectorAll('article')).toHaveLength(1)
      expect(gallery()?.querySelector('[data-testid="plugin-summary"]')).not.toBeNull()
      view.state.context = { ...scope, profile: 'other' }
      await render()
      expect(favorites().textContent).toContain('(0)')
      expect(host.querySelector('[data-testid="market-undo"]')).toBeNull()
      view.state.context = { ...scope, authScope: 'another' }
      await render()
      expect(favorites().textContent).toContain('(0)')
      view.state.context = scope
      history.replaceState(null, '', '?remote=https%3A%2F%2Fexample.test')
      await render()
      expect(favorites().textContent).toContain('(0)')
      history.replaceState(null, '', url)
      view.state.catalog = [local]
      await render()
      expect(favorites().textContent).toContain('(0)')
      await act(async () => pin('local').click())
      view.state.catalog = [local, { ...item, version: '2.0.0' }]
      await render()
      await act(async () => favorites().click())
      expect(favorites().textContent).toContain('(2)')
      expect(gallery()?.querySelectorAll('article')).toHaveLength(2)
      expect(gallery()?.querySelectorAll('article img[alt]')).toHaveLength(2)
      expect(gallery()?.textContent).toContain('2.0.0')
      await act(async () => pin('local').click())
      await act(async () => pin('official').click())
      expect(favorites().textContent).toContain('(0)')
      expect(host.textContent).toContain('market.noFavorites')
      expect(document.activeElement).toBe(favorites())
      await act(async () => marketButton(host, '[data-testid="market-undo"]').click())
      expect(gallery()?.querySelectorAll('article')).toHaveLength(1)
      expect(document.activeElement).toBe(pin('official'))
    } finally {
      history.replaceState(null, '', url)
      await act(async () => root.unmount())
    }
  })

  it('restores legacy folded pins as favorites and invalidates stale undo across tabs', async () => {
    const one = channelCatalogEntry('sync-first', 'First', '1')
    const two = channelCatalogEntry('sync-second', 'Second', '1')
    const { view } = createMarketHarness({ catalog: [one, two] })
    view.state.context = {
      clientId: 'test',
      profile: 'tab-sync',
      permissions: ['packages.read'],
      readOnly: true,
    }
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    const button = (selector: string) => marketButton(host, selector)
    const key = marketStorageKey(view.state.context)!
    const pins = () => JSON.parse(localStorage.getItem(key)!).pins
    localStorage.setItem(key, JSON.stringify({ pins: [`official:${one.id}`], folded: true }))
    try {
      await act(async () => root.render(createElement(MarketTab, { view, t: (key) => key })))
      expect(button(`[data-market-pin="official:${one.id}"]`).getAttribute('aria-pressed')).toBe('true')
      await act(async () => button(`[data-market-pin="official:${two.id}"]`).click())
      await act(async () => button('[data-testid="market-favorites"]').click())
      expect(host.querySelector('[data-market-pin]')?.getAttribute('data-market-pin')).toBe(
        `official:${two.id}`,
      )
      await act(async () => button('[data-testid="market-undo"]').click())
      expect(pins()).toEqual([`official:${one.id}`])
      await act(async () => button('[data-testid="market-discover"]').click())
      await act(async () => button(`[data-market-pin="official:${one.id}"]`).click())
      const external = JSON.stringify({ pins: [`official:${two.id}`], folded: false })
      localStorage.setItem(key, external)
      await act(async () => {
        window.dispatchEvent(new StorageEvent('storage', { key, newValue: external }))
      })
      expect(host.querySelector('[data-testid="market-undo"]')).toBeNull()
      expect(button(`[data-market-pin="official:${two.id}"]`).getAttribute('aria-pressed')).toBe('true')
      await act(async () => button(`[data-market-pin="official:${one.id}"]`).click())
      expect(pins()).toEqual([`official:${one.id}`, `official:${two.id}`])
      // Another tab removed the first favorite, but its storage event has not arrived yet.
      localStorage.setItem(key, external)
      await act(async () => button(`[data-market-pin="official:${one.id}"]`).click())
      expect(pins()).toEqual([`official:${one.id}`, `official:${two.id}`])
      await act(async () => button('[data-testid="market-undo"]').click())
      expect(pins()).toEqual([`official:${two.id}`])
    } finally {
      await act(async () => root.unmount())
      localStorage.removeItem(key)
    }
  })

  it('keeps favorites in page memory when storage is unavailable, and filters to supported newer releases', async () => {
    const item = channelCatalogEntry('pin-update', 'Plugin', '1')
    const current: PackageInstalledDescriptor = {
      ...item,
      trusted: true,
      desired: 'enabled',
      actual: 'running',
      blockers: [],
    }
    const { view } = createMarketHarness({
      catalog: [
        item,
        { ...item, version: '1.10.0' },
        { ...item, version: '1.2.0' },
        { ...item, version: '2.0.0', compatibility: 'unsupported' },
        channelCatalogEntry('other', 'Other', '2'),
      ],
      installed: [current],
    })
    view.state.context = {
      clientId: 'test',
      profile: 'storage',
      readOnly: true,
      permissions: ['packages.read'],
    }
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    const storage = vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
      throw new Error('Unavailable')
    })
    try {
      await act(async () => root.render(createElement(MarketTab, { view, t: (key) => key })))
      await act(async () => marketButton(host, '[data-market-pin]').click())
      await act(async () => host.querySelector<HTMLButtonElement>('.plugins-page-card-title')!.click())
      const combo = document.querySelector('[data-testid="market-version-picker"] [role="combobox"]')!
      await act(async () => combo.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })))
      const list = document.getElementById(combo.getAttribute('aria-controls')!)!
      await act(async () => list.querySelectorAll<HTMLElement>('[role="option"]')[3]!.click())
      expect(host.querySelector('article')?.getAttribute('data-plugin-version')).toBe('2.0.0')
      await act(async () =>
        document.querySelector<HTMLButtonElement>('[aria-label="community.close"]')!.click(),
      )
      await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="market-updates"]')!.click())
      expect(host.querySelectorAll('[data-testid="market-card"]')).toHaveLength(1)
      expect(
        host.querySelector('[data-testid="market-list"] article')?.getAttribute('data-plugin-version'),
      ).toBe('1.10.0')
      expect(host.querySelector('[data-testid="channel-suite-card"]')).toBeNull()
      expect(host.querySelector('[data-testid="market-favorites"]')?.textContent).toContain('(1)')
      await act(async () => host.querySelector<HTMLButtonElement>('.plugins-page-card-title')!.click())
      const picker = document.querySelector('[data-testid="market-version-picker"] [role="combobox"]')!
      await act(async () => picker.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })))
      const options = document.getElementById(picker.getAttribute('aria-controls')!)!
      const currentOption = [...options.querySelectorAll<HTMLElement>('[role="option"]')].find(
        (option) => option.textContent === 'v1.0.0',
      )
      expect(currentOption).toBeDefined()
      await act(async () => currentOption!.click())
      expect(document.querySelector('[data-testid="market-check"]')).toBeNull()
      expect(document.querySelector('.market-detail-note')?.textContent).toContain(
        'community.installedCurrent',
      )
      await act(async () =>
        document.querySelector<HTMLButtonElement>('[aria-label="community.close"]')!.click(),
      )
      expect(
        host.querySelector('[data-testid="market-list"] article')?.getAttribute('data-plugin-version'),
      ).toBe('1.10.0')
      await act(async () => marketButton(host, '[data-testid="market-undo"]').click())
      expect(host.querySelector('[data-market-pin]')?.getAttribute('aria-pressed')).toBe('false')
      expect(host.querySelector('[data-testid="market-list"]')?.textContent).toContain('1.10.0')
      view.state.installed = [{ ...current, version: '1.10.0' }]
      await act(async () => root.render(createElement(MarketTab, { view, t: (key) => key })))
      expect(host.querySelector('[data-testid="market-card"]')).toBeNull()
      await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="market-updates"]')!.click())
      const updated = host.querySelector('[data-testid="market-card"]')!
      expect(updated.getAttribute('data-plugin-version')).toBe('1.10.0')
      expect(updated.textContent).toContain('market.installed')
    } finally {
      storage.mockRestore()
      await act(async () => root.unmount())
    }
  })

  it('retries the exact update checked from details even when a newer version is available', async () => {
    const item = channelCatalogEntry('versions', 'Plugin', '1')
    const release = (version: string) => ({
      ...item,
      version,
      source: { ...item.source, ref: `npm:${item.id}@${version}` },
    })
    const { view } = createMarketHarness({
      catalog: [item, release('1.2.0'), release('1.10.0')],
      installed: [{ ...item, trusted: true, desired: 'enabled', actual: 'running', blockers: [] }],
    })
    const check = vi.fn()
    Object.assign(view, {
      primaryAction: (row: PackageCatalogDescriptor) => ({
        disabled: false,
        run: () => check(row.source.ref),
      }),
      inspectFailure: () =>
        check.mock.calls.length ? { code: 'E_TIMEOUT', message: 'timed out' } : undefined,
    })
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    try {
      await act(async () => root.render(createElement(MarketTab, { view, t: (key) => key })))
      await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="market-updates"]')!.click())
      await act(async () => host.querySelector<HTMLButtonElement>('.plugins-page-card-title')!.click())
      const combo = document.querySelector('[data-testid="market-version-picker"] [role="combobox"]')!
      await act(async () => combo.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })))
      const options = document.getElementById(combo.getAttribute('aria-controls')!)!
      const target = [...options.querySelectorAll<HTMLElement>('[role="option"]')].find(
        (option) => option.textContent === 'v1.2.0',
      )
      await act(async () => target!.click())
      await act(async () =>
        document.querySelector<HTMLButtonElement>('[data-testid="market-check"]')!.click(),
      )
      expect(check).toHaveBeenCalledWith(release('1.2.0').source.ref)
      const retry = host.querySelector<HTMLButtonElement>('[data-testid="market-install-retry"]')
      expect(retry).not.toBeNull()
      await act(async () => retry!.click())
      expect(check.mock.calls).toEqual([[release('1.2.0').source.ref], [release('1.2.0').source.ref]])
    } finally {
      await act(async () => root.unmount())
      host.remove()
    }
  })

  it('keeps a failed catalog check and its retry with the source that initiated it', async () => {
    const item = channelCatalogEntry('retry', 'Plugin', '1')
    const local: PackageCatalogDescriptor = {
      ...item,
      source: { type: 'file', ref: 'file:/tmp/retry' },
      presentation: { origin: 'local-source', rows: [] },
    }
    const { view } = createMarketHarness({ catalog: [item, local] })
    const failure = vi.fn(() => undefined as { code: string; message: string } | undefined)
    Object.assign(view, { inspectFailure: failure })
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    try {
      const render = () => root.render(createElement(MarketTab, { view, t: (key) => key }))
      await act(async () => render())
      const cards = host.querySelectorAll<HTMLElement>('[data-testid="market-card"]')
      expect(cards).toHaveLength(2)
      await act(async () =>
        cards[1]!.querySelector<HTMLButtonElement>('[data-testid="market-install"]')!.click(),
      )
      failure.mockReturnValue({ code: 'E_TIMEOUT', message: 'timed out' })
      await act(async () => render())
      expect(cards[0]?.querySelector('[data-testid="market-install-retry"]')).toBeNull()
      expect(cards[1]?.querySelector('[data-testid="market-install-retry"]')).not.toBeNull()
    } finally {
      await act(async () => root.unmount())
    }
  })

  it('rechecks inventory after a failed overview even when the catalog recovered', async () => {
    const { view, refresh } = createMarketHarness({})
    view.state.inventoryAuthoritative = false
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    const render = () => act(async () => root.render(createElement(MarketTab, { view, t: (key) => key })))
    try {
      await render()
      const updates = host.querySelector<HTMLButtonElement>('[data-testid="market-updates"]')!
      await act(async () => updates.click())
      expect(host.textContent).not.toContain('market.noUpdates')
      expect(updates.textContent).not.toContain('0')
      expect(host.textContent).toContain('market.inventoryFailed')
      await act(async () =>
        host.querySelector<HTMLButtonElement>('[data-testid="market-catalog-retry"]')!.click(),
      )
      expect(refresh).toHaveBeenCalledTimes(1)
      expect(view.loadCatalog).not.toHaveBeenCalled()
      view.state.inventoryAuthoritative = true
      await render()
      expect(host.textContent).not.toContain('market.inventoryFailed')
      expect(updates.textContent).toContain('0')
      expect(host.textContent).toContain('market.noUpdates')
    } finally {
      await act(async () => root.unmount())
    }
  })

  it('keeps an incomplete catalog from claiming no updates and offers to reload it', async () => {
    const { view } = createMarketHarness({})
    view.state.connection = 'offline'
    view.state.error = { code: 'CATALOG_ERROR', message: 'Read failed' }
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    try {
      await act(async () => root.render(createElement(MarketTab, { view, t: (key) => key })))
      await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="market-updates"]')!.click())
      expect(host.textContent).not.toContain('market.noUpdates')
      expect(host.textContent).toContain('market.catalogFailed')
      await act(async () =>
        host.querySelector<HTMLButtonElement>('[data-testid="market-catalog-retry"]')!.click(),
      )
      expect(view.loadCatalog).toHaveBeenCalled()
    } finally {
      await act(async () => root.unmount())
    }
  })

  it('does not report zero updates while community discovery has failed', async () => {
    const { view } = createMarketHarness({
      community: {
        state: 'failed',
        error: 'network',
        lastSuccessAt: null,
        nextAttemptAt: null,
        totalReported: 0,
        items: [],
      },
    })
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    try {
      await act(async () => root.render(createElement(MarketTab, { view, t: (key) => key })))
      const button = host.querySelector<HTMLButtonElement>('[data-testid="market-updates"]')!
      await act(async () => button.click())
      expect(button.textContent).not.toContain('0')
      expect(host.textContent).not.toContain('market.noUpdates')
      expect(host.textContent).toContain('community.loadFailed')
    } finally {
      await act(async () => root.unmount())
    }
  })

  it('shows Browser and Computer Use first without promoting a community namesake or reordering favorites', async () => {
    const browser = 'official:@agnes/browser'
    const computer = 'official:@agnes/computer-use'
    const catalog = ['other', 'computer-use', 'browser'].map((slug) => ({
      ...channelCatalogEntry(slug, slug, '1'),
      id: `@agnes/${slug}`,
      provides: ['tool' as const],
    }))
    const community = {
      state: 'ready' as const,
      error: null,
      lastSuccessAt: '2026-12-03T00:00:00.000Z',
      nextAttemptAt: null,
      totalReported: 1,
      items: [
        {
          id: '@agnes/browser',
          name: 'Community browser',
          fullName: 'example/browser',
          description: 'Community',
        },
      ],
      featured: [browser, computer],
    }
    const { view } = createMarketHarness({ catalog, community })
    view.state.communityVersion = 4
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    const render = () => act(async () => root.render(createElement(MarketTab, { view, t: (key) => key })))
    const keys = () =>
      Array.from(host.querySelectorAll('footer [data-market-pin]'), (node) =>
        node.getAttribute('data-market-pin'),
      )
    const click = (selector: string) => act(async () => marketButton(host, selector).click())
    try {
      await render()
      expect(keys()).toEqual([browser, computer, 'official:@agnes/other', 'community:@agnes/browser'])
      expect(host.querySelectorAll('[data-testid="market-card"] .market-featured')).toHaveLength(2)
      expect(host.querySelector('[data-testid="community-card"] .market-featured')).toBeNull()
      await click(`[data-market-pin="${browser}"]`)
      await click(`[data-market-pin="${computer}"]`)
      await click('[data-testid="market-favorites"]')
      expect(keys()).toEqual([computer, browser])
      expect(host.querySelector('.market-featured')).toBeNull()
      await click('[data-testid="market-discover"]')
      view.state.community = {
        ...community,
        featured: ['official:@future/missing', '@agnes/browser', 'official:@agnes/other'],
      }
      await render()
      expect(keys()).toEqual(['community:@agnes/browser', 'official:@agnes/other', computer, browser])
      expect(host.querySelectorAll('.market-featured')).toHaveLength(2)
      view.state.community = { ...community, featured: [] }
      await render()
      expect(keys()[0]).toBe('official:@agnes/other')
      expect(host.querySelector('.market-featured')).toBeNull()
    } finally {
      await act(async () => root.unmount())
      host.remove()
    }
  })

  it('features indexed packages only on Discover and keeps favorites independent across a reordering', async () => {
    const items = ['one', 'two', 'three', 'four', 'five'].map((id) => ({
      id: `@test/${id}`,
      fullName: `test/${id}`,
      description: 'test',
      name: id,
      versions: [
        {
          version: '1.0.0',
          source: { type: 'git' as const, ref: `git:https://github.com/test/${id}.git#${'a'.repeat(40)}` },
          compatibility: { kind: 'undeclared' as const },
          provides: ['tool' as const],
        },
      ],
    }))
    const featured = ['@test/four', '@test/three', '@test/two', '@test/one']
    const community = {
      state: 'ready' as const,
      error: null,
      lastSuccessAt: '2026-12-03T00:00:00.000Z',
      nextAttemptAt: null,
      totalReported: items.length,
      items,
      featured,
    }
    const { view } = createMarketHarness({ community })
    view.state.communityVersion = 4
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    const render = () => act(async () => root.render(createElement(MarketTab, { view, t: (key) => key })))
    const order = () =>
      Array.from(host.querySelectorAll('footer [data-market-pin]'), (node) =>
        node.getAttribute('data-market-pin')?.slice('community:'.length),
      )
    const click = (selector: string) => act(async () => marketButton(host, selector).click())
    try {
      await render()
      expect(order()).toEqual([...featured, '@test/five'])
      expect(host.querySelectorAll('[data-testid="market-featured"]')).toHaveLength(4)
      await click('[data-market-pin="community:@test/four"]')
      await click('[data-market-pin="community:@test/two"]')
      expect(order()).toEqual([...featured, '@test/five'])
      await click('[data-testid="market-favorites"]')
      expect(order()).toEqual(['@test/two', '@test/four'])
      view.state.community = { ...community, featured: ['@test/one', '@test/four'] }
      await render()
      expect(order()).toEqual(['@test/two', '@test/four'])
      await click('[data-testid="market-discover"]')
      expect(order()).toEqual(['@test/one', '@test/four', '@test/two', '@test/three', '@test/five'])
      view.query = 'test'
      await render()
      expect(order()).toEqual(items.map((item) => item.id))
      expect(host.querySelectorAll('[data-testid="market-featured"]')).toHaveLength(0)
      view.query = ''
      view.state.community = { ...community, featured: [] }
      await render()
      expect(order()).toEqual(items.map((item) => item.id))
      view.state.inventoryAuthoritative = false
      await render()
      await click('[data-testid="market-favorites"]')
      await click('[data-market-pin="community:@test/two"]')
      await click('[data-market-pin="community:@test/four"]')
      expect(host.textContent).toContain('market.noFavorites')
      expect(host.textContent).toContain('market.inventoryFailed')
      await click('[data-testid="market-undo"]')
      expect(order()).toEqual(['@test/four'])
    } finally {
      await act(async () => root.unmount())
      host.remove()
    }
  })

  it('keeps both host and community candidates when third-party package names overlap', async () => {
    const item = channelCatalogEntry('shared', 'Shared', '1', 'third-party')
    const { view } = createMarketHarness({
      catalog: [item],
      community: {
        state: 'ready',
        error: null,
        lastSuccessAt: '2026-12-03T00:00:00.000Z',
        nextAttemptAt: null,
        totalReported: 1,
        items: [
          {
            id: item.id,
            name: item.id,
            fullName: 'acme/shared',
            description: 'Community',
            author: 'acme',
            versions: [
              {
                version: '2.0.0',
                source: { type: 'git', ref: `git:https://github.com/acme/shared.git#${'a'.repeat(40)}` },
                compatibility: { kind: 'declared-compatible', range: '^1.0.0' },
                provides: ['channel'],
              },
            ],
          },
        ],
      },
    })
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    try {
      await act(async () => root.render(createElement(MarketTab, { view, t: (key) => key })))
      expect(host.querySelectorAll('[data-market-pin]')).toHaveLength(2)
      await act(async () => marketButton(host, '[data-market-pin]').click())
      expect(host.querySelector('[data-testid="market-list"]')?.textContent).toContain('2.0.0')
      await act(async () => marketButton(host, '[data-testid="market-favorites"]').click())
      expect(host.querySelector('[data-testid="market-list"]')?.textContent).toContain('1.0.0')
      expect(host.querySelector('[data-testid="market-list"]')?.textContent).not.toContain('2.0.0')
    } finally {
      await act(async () => root.unmount())
    }
  })

  it.each([false, true])('updates suite members (stale=%s)', async (stale) => {
    const feishu = channelCatalogEntry('feishu', 'Feishu', '1')
    const dingtalk = channelCatalogEntry('dingtalk', 'DingTalk', '2')
    const wecom = channelCatalogEntry('wecom', 'WeCom', '3')
    const wechat = channelCatalogEntry('wechat', 'WeChat', '4')
    const searchTool: PackageCatalogDescriptor = {
      ...channelCatalogEntry('search', 'Search Tool', '5'),
      id: '@acme/search-tool',
      source: { type: 'npm', ref: 'npm:@acme/search-tool@1.0.0' },
      provides: ['tool'],
    }
    const installedFeishu: PackageInstalledDescriptor = {
      id: feishu.id,
      version: feishu.version,
      source: feishu.source,
      integrity: feishu.integrity,
      capabilityHash: 'a'.repeat(64),
      trusted: true,
      desired: 'enabled',
      actual: 'running',
      provides: ['channel'],
      contributions: [],
      blockers: [],
      ...(feishu.metadata ? { metadata: feishu.metadata } : {}),
    }
    const dingtalkPreview = makePreview(dingtalk, 'b'.repeat(64), 'https://api.dingtalk.com')
    const wecomPreview = makePreview(wecom, 'c'.repeat(64), 'https://qyapi.weixin.qq.com')
    const { view, api, refresh } = createMarketHarness({
      catalog: [feishu, dingtalk, wecom, wechat, searchTool],
      installed: [
        installedFeishu,
        {
          ...installedFeishu,
          id: dingtalk.id,
          version: '0.9.0',
          source: { type: 'npm', ref: `npm:${dingtalk.id}@0.9.0` },
        },
        {
          ...installedFeishu,
          id: wecom.id,
          version: wecom.version,
          source: { type: 'git', ref: `git:https://example.test/old-wecom.git#${'a'.repeat(40)}` },
        },
      ],
      previewsBySourceRef: {
        [dingtalk.source.ref]: dingtalkPreview,
        [wecom.source.ref]: wecomPreview,
      },
    })
    const activation = {
      expectedInstalledIntegrity: installedFeishu.integrity,
      expectedActiveIntegrity: installedFeishu.integrity,
      trust: { integrity: dingtalk.integrity, capabilityHash: 'b'.repeat(64) },
    }
    vi.spyOn(view, 'reviewedUpdateActivation').mockImplementation((current) =>
      current.id === dingtalk.id ? activation : undefined,
    )

    const invalidated = vi.fn()
    const channelsUpdated = vi.fn()
    window.addEventListener(PLUGINS_INVALIDATED, invalidated)
    window.addEventListener(CHANNELS_CHANGED, channelsUpdated)

    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    try {
      await act(async () => {
        root.render(createElement(MarketTab, { view, t: (key) => key }))
      })
      const suite = host.querySelector('[data-testid="channel-suite-card"]')
      expect(suite).not.toBeNull()
      // Individual packages remain independently listed in the marketplace gallery.
      expect(host.querySelectorAll('[data-testid="market-card"]')).toHaveLength(5)

      const feishuCheck = host.querySelector<HTMLInputElement>(
        `[data-testid="channel-suite-check-${feishu.id}"]`,
      )
      const dingtalkCheck = host.querySelector<HTMLInputElement>(
        `[data-testid="channel-suite-check-${dingtalk.id}"]`,
      )
      const wecomCheck = host.querySelector<HTMLInputElement>(
        `[data-testid="channel-suite-check-${wecom.id}"]`,
      )
      expect(feishuCheck?.checked).toBe(true)
      expect(feishuCheck?.disabled).toBe(true)
      expect(dingtalkCheck?.disabled).toBe(false)
      expect(wecomCheck?.disabled).toBe(false)
      expect(
        host
          .querySelector(`[data-testid="channel-suite-member"][data-package-id="${feishu.id}"]`)
          ?.querySelector('[data-testid="channel-suite-installed-badge"]'),
      ).not.toBeNull()

      await act(async () => {
        dingtalkCheck?.click()
        wecomCheck?.click()
      })
      const reviewButton = host.querySelector<HTMLButtonElement>('[data-testid="channel-suite-review"]')
      expect(reviewButton?.disabled).toBe(false)
      await act(async () => {
        reviewButton?.click()
      })

      await vi.waitFor(() =>
        expect(host.querySelector('[data-testid="channel-suite-review-panel"]')).not.toBeNull(),
      )
      expect(api.inspect).toHaveBeenCalledTimes(2)
      expect(api.inspect).toHaveBeenNthCalledWith(1, dingtalk.source)
      expect(api.inspect).toHaveBeenNthCalledWith(2, wecom.source)
      expect(host.textContent).toContain('https://api.dingtalk.com')
      expect(host.textContent).toContain('https://qyapi.weixin.qq.com')

      const confirmButton = host.querySelector<HTMLButtonElement>(
        '[data-testid="channel-suite-confirm-install"]',
      )
      expect(confirmButton?.disabled).toBe(false)
      if (stale)
        view.state.installed = view.state.installed.map((row) =>
          row.id === dingtalk.id ? { ...row, version: '0.9.1', integrity: `sha256-${'f'.repeat(64)}` } : row,
        )
      await act(async () => {
        confirmButton?.click()
      })

      await vi.waitFor(() => {
        expect(
          host
            .querySelector(`[data-testid="channel-suite-review-item"][data-package-id="${wecom.id}"]`)
            ?.getAttribute('data-status'),
        ).toBe('installed')
      })
      expect(api.install).not.toHaveBeenCalled()
      expect(api.update.mock.calls).toEqual([
        ...(stale ? [] : [[dingtalk.id, dingtalk.source, dingtalk.integrity, activation]]),
        [wecom.id, wecom.source, wecom.integrity, undefined],
      ])
      expect(api.trust.mock.calls).toEqual([[wecom.id, wecom.integrity, 'c'.repeat(64)]])
      expect(api.enable.mock.calls).toEqual([[wecom.id]])
      if (stale)
        expect(
          host.querySelector(`[data-testid="channel-suite-review-item"][data-package-id="${dingtalk.id}"]`)
            ?.textContent,
        ).toContain('market.channelSuite.error.stale')
      expect(refresh).toHaveBeenCalled()
      expect(invalidated).toHaveBeenCalled()
      expect(channelsUpdated).toHaveBeenCalled()

      // Hides Channel Suite card when filtered to a non-channel kind (e.g. 'tool').
      view.kind = 'tool'
      await act(async () => {
        root.render(createElement(MarketTab, { view, t: (key) => key }))
      })
      expect(host.querySelector('[data-testid="channel-suite-card"]')).toBeNull()
    } finally {
      window.removeEventListener(PLUGINS_INVALIDATED, invalidated)
      window.removeEventListener(CHANNELS_CHANGED, channelsUpdated)
      await act(async () => root.unmount())
    }
  })

  it.each(['version', 'source', 'integrity', 'git-ref'] as const)(
    'binds suite review to the selected connector (%s)',
    async (variant) => {
      const entry = channelCatalogEntry('review', 'Review', '1')
      const repository = 'git:https://example.test/channel.git'
      const pinned: PackageSource = { type: 'git', ref: `${repository}#${'a'.repeat(40)}` }
      const selected = variant === 'git-ref' ? { type: 'git' as const, ref: `${repository}#v1` } : pinned
      const member = {
        ...entry,
        source: selected,
        name: 'Review',
        summary: '',
        origin: 'official',
        installed: false,
      }
      const preview = makePreview({ ...entry, source: pinned }, 'a'.repeat(64), 'https://example.test')
      if (variant === 'version') preview.version = '2.0.0'
      if (variant === 'source') preview.source = { ...pinned, ref: `${repository}#${'b'.repeat(40)}` }
      if (variant === 'integrity') preview.integrity = `sha256-${'b'.repeat(64)}`
      const { view } = createMarketHarness({ previewsBySourceRef: { [member.source.ref]: preview } })
      if (!view.api) throw new Error('missing market API')
      const review = await inspectSuiteMember(view.api, member, AbortSignal.timeout(1000), (key) => key)
      expect(review.status).toBe(variant === 'git-ref' ? 'ready' : 'failed')
    },
  )

  it('isolates a single enterprise-policy-blocked platform while allowing the remaining 3 channel packages to install independently', async () => {
    const feishu = channelCatalogEntry('feishu', 'Feishu', '1')
    const dingtalk = channelCatalogEntry('dingtalk', 'DingTalk', '2')
    const wecom = channelCatalogEntry('wecom', 'WeCom', '3')
    const wechat = channelCatalogEntry('wechat', 'WeChat', '4')

    const feishuPreview = makePreview(feishu, '1'.repeat(64), 'https://open.feishu.cn')
    const dingtalkBlocked = makePreview(dingtalk, '2'.repeat(64), 'https://api.dingtalk.com', [
      { code: 'policy', references: ['capability-blocked', 'network:https://api.dingtalk.com'] },
    ])
    const wecomPreview = makePreview(wecom, '3'.repeat(64), 'https://qyapi.weixin.qq.com')
    const wechatPreview = makePreview(wechat, '4'.repeat(64), 'https://ilinkai.weixin.qq.com')

    const { view, api, refresh } = createMarketHarness({
      catalog: [feishu, dingtalk, wecom, wechat],
      kind: 'channel',
      previewsBySourceRef: {
        [feishu.source.ref]: feishuPreview,
        [dingtalk.source.ref]: dingtalkBlocked,
        [wecom.source.ref]: wecomPreview,
        [wechat.source.ref]: wechatPreview,
      },
    })

    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    try {
      await act(async () => {
        root.render(createElement(MarketTab, { view, t: (key) => key }))
      })
      for (const entry of [feishu, dingtalk, wecom, wechat]) {
        const box = host.querySelector<HTMLInputElement>(`[data-testid="channel-suite-check-${entry.id}"]`)
        await act(async () => {
          box?.click()
        })
      }
      await act(async () => {
        host.querySelector<HTMLButtonElement>('[data-testid="channel-suite-review"]')?.click()
      })

      await vi.waitFor(() =>
        expect(host.querySelector('[data-testid="channel-suite-partial-block"]')).not.toBeNull(),
      )
      expect(api.inspect).toHaveBeenCalledTimes(4)

      const dingtalkRow = host.querySelector(
        `[data-testid="channel-suite-review-item"][data-package-id="${dingtalk.id}"]`,
      )
      expect(dingtalkRow?.getAttribute('data-status')).toBe('blocked')
      expect(dingtalkRow?.querySelector('[data-testid="channel-suite-item-blocked"]')).not.toBeNull()
      expect(dingtalkRow?.textContent).toContain('network:https://api.dingtalk.com')

      for (const allowed of [feishu, wecom, wechat]) {
        const row = host.querySelector(
          `[data-testid="channel-suite-review-item"][data-package-id="${allowed.id}"]`,
        )
        expect(row?.getAttribute('data-status')).toBe('ready')
      }

      const confirmButton = host.querySelector<HTMLButtonElement>(
        '[data-testid="channel-suite-confirm-install"]',
      )
      expect(confirmButton?.disabled).toBe(false)
      await act(async () => {
        confirmButton?.click()
      })

      await vi.waitFor(() => {
        expect(
          host
            .querySelector(`[data-testid="channel-suite-review-item"][data-package-id="${wechat.id}"]`)
            ?.getAttribute('data-status'),
        ).toBe('installed')
      })

      // ONLY the 3 unblocked packages were installed, trusted, and enabled.
      expect(api.install).toHaveBeenCalledTimes(3)
      expect(api.install.mock.calls.map(([source]) => source.ref)).toEqual([
        feishu.source.ref,
        wecom.source.ref,
        wechat.source.ref,
      ])
      expect(api.trust.mock.calls.map(([id, , hash]) => [id, hash])).toEqual([
        [feishu.id, '1'.repeat(64)],
        [wecom.id, '3'.repeat(64)],
        [wechat.id, '4'.repeat(64)],
      ])
      expect(api.enable.mock.calls.map(([id]) => id)).toEqual([feishu.id, wecom.id, wechat.id])
      expect(
        host
          .querySelector(`[data-testid="channel-suite-review-item"][data-package-id="${dingtalk.id}"]`)
          ?.getAttribute('data-status'),
      ).toBe('blocked')
      expect(refresh).toHaveBeenCalled()
    } finally {
      await act(async () => root.unmount())
    }
  })

  it('lists community third-party channel packages under the channel filter with identical capabilities and review flow', async () => {
    const commit = 'd'.repeat(40)
    const slackSource: PackageSource = {
      type: 'git',
      ref: `git:https://github.com/community-dev/slack-channel.git#${commit}`,
    }
    const discordSource: PackageSource = {
      type: 'git',
      ref: `git:https://github.com/community-dev/discord-channel.git#${commit}`,
    }
    const communitySnapshot: NonNullable<PackageCatalogPage['communityIndex']> = {
      state: 'ready',
      lastSuccessAt: '2026-12-03T00:00:00.000Z',
      nextAttemptAt: null,
      error: null,
      totalReported: 3,
      items: [
        {
          id: '@community-dev/channel-slack',
          name: '@community-dev/channel-slack',
          title: { en: 'Slack Community Connector' },
          fullName: 'community-dev/slack-channel',
          description: 'Community Slack messaging channel',
          author: 'community-dev',
          versions: [
            {
              version: '1.2.0',
              source: slackSource,
              provides: ['channel'],
              compatibility: { kind: 'declared-compatible', range: '^1.0.0' },
            },
          ],
        },
        {
          id: '@community-dev/channel-discord',
          name: '@community-dev/channel-discord',
          title: { en: 'Discord Community Connector' },
          fullName: 'community-dev/discord-channel',
          description: 'Community Discord messaging channel',
          author: 'community-dev',
          versions: [
            {
              version: '1.0.0',
              source: discordSource,
              provides: ['channel'],
              compatibility: { kind: 'declared-compatible', range: '^1.0.0' },
            },
          ],
        },
        {
          id: '@community-dev/notes-tool',
          name: '@community-dev/notes-tool',
          title: { en: 'Notes Tool' },
          fullName: 'community-dev/notes-tool',
          description: 'Non-channel tool plugin',
          author: 'community-dev',
          versions: [
            {
              version: '1.0.0',
              source: {
                type: 'git',
                ref: `git:https://github.com/community-dev/notes-tool.git#${commit}`,
              },
              provides: ['tool'],
              compatibility: { kind: 'declared-compatible', range: '^1.0.0' },
            },
          ],
        },
      ],
      collections: [
        {
          id: 'channel-suite',
          name: 'Messaging Channels',
          provides: ['channel'],
          memberIds: ['@community-dev/channel-slack', '@community-dev/channel-discord'],
          curated: false,
        },
      ],
    }

    const { view, inspectView } = createMarketHarness({
      community: communitySnapshot,
      kind: 'channel',
    })
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    try {
      await act(async () => {
        root.render(createElement(MarketTab, { view, t: (key) => key }))
      })
      // Non-channel community package is filtered out; both community channel packages appear equally.
      const cards = host.querySelectorAll('[data-testid="community-card"]')
      expect(cards).toHaveLength(2)
      expect(host.querySelectorAll('[data-testid="community-card"] img[alt]')).toHaveLength(2)
      expect(host.querySelector('[data-testid="channel-suite-card"] img[alt]')).not.toBeNull()
      expect(host.textContent).toContain('Slack Community Connector')
      expect(host.textContent).toContain('Discord Community Connector')
      expect(host.textContent).not.toContain('Notes Tool')

      // Community third-party channel packages also populate the Channel Suite card without privileged IDs.
      expect(host.querySelector('[data-testid="channel-suite-card"]')).not.toBeNull()
      expect(
        host.querySelector('[data-testid="channel-suite-check-@community-dev/channel-slack"]'),
      ).not.toBeNull()

      // Individual community channel card opens details with channel capability and triggers inspect.
      await act(async () => {
        host.querySelector<HTMLButtonElement>('[data-testid="community-view"]')?.click()
      })
      const details = () => document.querySelector('[data-testid="community-details"]')
      await vi.waitFor(() => expect(details()).not.toBeNull())
      expect(details()?.textContent).toContain('kind.channel')
      const checkBtn = [...document.querySelectorAll<HTMLButtonElement>('button')].find(
        (btn) => btn.textContent === 'community.check',
      )
      await act(async () => {
        checkBtn?.click()
      })
      expect(inspectView).toHaveBeenCalledWith(
        slackSource,
        'install',
        expect.anything(),
        undefined,
        expect.stringMatching(/^community:/),
      )
    } finally {
      await act(async () => root.unmount())
    }
  })

  it('locks checkboxes during reviewed phase, prevents double-click review/install races, aborts polling cleanly, and refreshes inventory on partial install+trust failure', async () => {
    const feishu = channelCatalogEntry('feishu', 'Feishu', '1')
    const dingtalk = channelCatalogEntry('dingtalk', 'DingTalk', '2')
    const feishuPreview = makePreview(feishu, '1'.repeat(64), 'https://open.feishu.cn')
    const dingtalkPreview = makePreview(dingtalk, '2'.repeat(64), 'https://api.dingtalk.com')

    let resolveInspect!: () => void
    let resolveInstall!: () => void
    let runningOpId: string | undefined
    const harness = createMarketHarness({
      catalog: [feishu, dingtalk],
      kind: 'channel',
      previewsBySourceRef: {
        [feishu.source.ref]: feishuPreview,
        [dingtalk.source.ref]: dingtalkPreview,
      },
    })
    const { view, api, refresh } = harness
    const baseInspect = api.inspect.getMockImplementation()!
    const baseInstall = api.install.getMockImplementation()!
    const baseOperation = api.operation.getMockImplementation()!
    let delayInspect = true
    let delayInstall = true
    let failTrust = true

    api.inspect.mockImplementation(async (source: PackageSource) => {
      if (delayInspect) {
        await new Promise<void>((resolve) => {
          resolveInspect = resolve
        })
      }
      return baseInspect(source)
    })
    api.install.mockImplementation(async (source: PackageSource, integrity: string) => {
      if (delayInstall) {
        await new Promise<void>((resolve) => {
          resolveInstall = resolve
        })
      }
      return baseInstall(source, integrity)
    })
    api.trust.mockImplementation(async () => {
      if (failTrust) throw new Error('Trust approval denied')
      return { operationId: 'op-trust-ok', state: 'received' as const }
    })
    api.operation.mockImplementation(async (operationId: string) => {
      if (runningOpId && operationId === runningOpId) {
        return {
          operationId,
          profile: 'default',
          operation: 'inspect',
          state: 'inspecting',
          progress: 50,
          startedAt: '2026-12-03T00:00:00.000Z',
          updatedAt: '2026-12-03T00:00:01.000Z',
        }
      }
      return baseOperation(operationId)
    })

    const rejections: unknown[] = []
    const onRejection = (event: PromiseRejectionEvent) => {
      event.preventDefault()
      rejections.push(event.reason)
    }
    const packagesChanged = vi.fn()
    const pluginsInvalidated = vi.fn()
    const channelsUpdated = vi.fn()
    window.addEventListener('unhandledrejection', onRejection)
    window.addEventListener('agnes:packages-changed', packagesChanged)
    window.addEventListener(PLUGINS_INVALIDATED, pluginsInvalidated)
    window.addEventListener(CHANNELS_CHANGED, channelsUpdated)

    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    try {
      await act(async () => {
        root.render(createElement(MarketTab, { view, t: (key) => key }))
      })

      const feishuCheck = host.querySelector<HTMLInputElement>(
        `[data-testid="channel-suite-check-${feishu.id}"]`,
      )!
      const dingtalkCheck = host.querySelector<HTMLInputElement>(
        `[data-testid="channel-suite-check-${dingtalk.id}"]`,
      )!
      await act(async () => {
        feishuCheck.click()
      })

      // Finding 4a: double-clicking Review synchronously only dispatches ONE api.inspect call.
      const reviewBtn = host.querySelector<HTMLButtonElement>('[data-testid="channel-suite-review"]')!
      await act(async () => {
        reviewBtn.click()
        reviewBtn.click()
      })
      expect(api.inspect).toHaveBeenCalledTimes(1)
      await act(async () => {
        resolveInspect()
      })
      await vi.waitFor(() => {
        const confirmBtn = host.querySelector<HTMLButtonElement>(
          '[data-testid="channel-suite-confirm-install"]',
        )
        expect(confirmBtn && !confirmBtn.disabled).toBe(true)
      })

      // Finding 3: checkboxes are disabled during phase === 'reviewed'.
      expect(feishuCheck.disabled).toBe(true)
      expect(dingtalkCheck.disabled).toBe(true)

      // Finding 4a: double-clicking Confirm Install synchronously only dispatches ONE api.install call.
      const confirmBtn = host.querySelector<HTMLButtonElement>(
        '[data-testid="channel-suite-confirm-install"]',
      )!
      await act(async () => {
        confirmBtn.click()
        confirmBtn.click()
      })
      expect(api.install).toHaveBeenCalledTimes(1)

      // Finding 4c: install succeeds, trust fails -> status is failed AND inventory refresh/events still fire!
      await act(async () => {
        resolveInstall()
      })
      await vi.waitFor(() =>
        expect(host.querySelector('[data-testid="channel-suite-done-banner"]')).not.toBeNull(),
      )
      expect(
        host
          .querySelector(`[data-testid="channel-suite-review-item"][data-package-id="${feishu.id}"]`)
          ?.getAttribute('data-status'),
      ).toBe('failed')
      expect(packagesChanged).toHaveBeenCalledTimes(1)
      expect(pluginsInvalidated).toHaveBeenCalledTimes(1)
      expect(channelsUpdated).toHaveBeenCalledTimes(1)
      expect(refresh).toHaveBeenCalledTimes(1)

      // Finding 4b: cancelling while polling an in-progress inspect produces zero unhandled rejections.
      await act(async () => {
        host.querySelector<HTMLButtonElement>('[data-testid="channel-suite-done"]')?.click()
      })
      delayInspect = false
      delayInstall = false
      failTrust = false
      api.inspect.mockImplementationOnce(async () => {
        runningOpId = 'op-stuck-poll'
        return { operationId: 'op-stuck-poll', state: 'received' as const }
      })
      await act(async () => {
        host.querySelector<HTMLInputElement>(`[data-testid="channel-suite-check-${dingtalk.id}"]`)?.click()
      })
      await act(async () => {
        host.querySelector<HTMLButtonElement>('[data-testid="channel-suite-review"]')?.click()
      })
      await vi.waitFor(() => expect(api.operation).toHaveBeenCalledWith('op-stuck-poll'))
      await act(async () => {
        host.querySelector<HTMLButtonElement>('[data-testid="channel-suite-review-cancel"]')?.click()
      })
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(rejections).toEqual([])
      expect(host.querySelector('[data-testid="channel-suite-review"]')).not.toBeNull()
    } finally {
      window.removeEventListener('unhandledrejection', onRejection)
      window.removeEventListener('agnes:packages-changed', packagesChanged)
      window.removeEventListener(PLUGINS_INVALIDATED, pluginsInvalidated)
      window.removeEventListener(CHANNELS_CHANGED, channelsUpdated)
      await act(async () => root.unmount())
    }
  })

  it('emits invalidation events and swallows refresh rejections when unmounted mid-batch after installing package 1', async () => {
    const feishu = channelCatalogEntry('feishu', 'Feishu', '1')
    const dingtalk = channelCatalogEntry('dingtalk', 'DingTalk', '2')
    const feishuPreview = makePreview(feishu, '1'.repeat(64), 'https://open.feishu.cn')
    const dingtalkPreview = makePreview(dingtalk, '2'.repeat(64), 'https://api.dingtalk.com')

    const { view, api, refresh } = createMarketHarness({
      catalog: [feishu, dingtalk],
      kind: 'channel',
      previewsBySourceRef: {
        [feishu.source.ref]: feishuPreview,
        [dingtalk.source.ref]: dingtalkPreview,
      },
    })

    let trustStarted!: () => void
    const trustStartedPromise = new Promise<void>((resolve) => {
      trustStarted = resolve
    })
    let resolveTrust!: (value: { operationId: string; state: 'received' }) => void
    api.trust.mockImplementation(
      () =>
        new Promise((resolve) => {
          trustStarted()
          resolveTrust = resolve
        }),
    )
    refresh.mockRejectedValue(new Error('refresh failed after unmount'))

    const rejections: unknown[] = []
    const onRejection = (event: PromiseRejectionEvent) => {
      event.preventDefault()
      rejections.push(event.reason)
    }
    const packagesChanged = vi.fn()
    const pluginsInvalidated = vi.fn()
    const channelsUpdated = vi.fn()
    window.addEventListener('unhandledrejection', onRejection)
    window.addEventListener('agnes:packages-changed', packagesChanged)
    window.addEventListener(PLUGINS_INVALIDATED, pluginsInvalidated)
    window.addEventListener(CHANNELS_CHANGED, channelsUpdated)

    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    try {
      await act(async () => {
        root.render(createElement(MarketTab, { view, t: (key) => key }))
      })
      for (const entry of [feishu, dingtalk]) {
        await act(async () => {
          host.querySelector<HTMLInputElement>(`[data-testid="channel-suite-check-${entry.id}"]`)?.click()
        })
      }
      await act(async () => {
        host.querySelector<HTMLButtonElement>('[data-testid="channel-suite-review"]')?.click()
      })
      await vi.waitFor(() => {
        const confirmBtn = host.querySelector<HTMLButtonElement>(
          '[data-testid="channel-suite-confirm-install"]',
        )
        expect(confirmBtn && !confirmBtn.disabled).toBe(true)
      })
      await act(async () => {
        host.querySelector<HTMLButtonElement>('[data-testid="channel-suite-confirm-install"]')?.click()
      })

      // Wait until package 1's install completed and trust is in-flight, then unmount mid-batch!
      await trustStartedPromise
      await act(async () => root.unmount())
      resolveTrust({ operationId: 'op-trust-late', state: 'received' })
      await vi.waitFor(() => {
        expect(packagesChanged).toHaveBeenCalledTimes(1)
        expect(pluginsInvalidated).toHaveBeenCalledTimes(1)
        expect(channelsUpdated).toHaveBeenCalledTimes(1)
        expect(refresh).toHaveBeenCalledTimes(1)
      })
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(rejections).toEqual([])
    } finally {
      window.removeEventListener('unhandledrejection', onRejection)
      window.removeEventListener('agnes:packages-changed', packagesChanged)
      window.removeEventListener(PLUGINS_INVALIDATED, pluginsInvalidated)
      window.removeEventListener(CHANNELS_CHANGED, channelsUpdated)
    }
  })
})
