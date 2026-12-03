/** @vitest-environment happy-dom */

import type {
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
import { MarketTab } from '../src/pages/plugins/market-tab.js'
import {
  buildInstalledSkillLookup,
  recordMarketSkillVersion,
  skillNeedsUpdate,
} from '../src/pages/plugins/skill-feed-match.js'
import { SkillMarketTab } from '../src/pages/plugins/skill-market-view.js'
import type { useSkillMarket } from '../src/pages/plugins/use-skill-market.js'

afterEach(() => document.body.replaceChildren())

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
      inspecting: () => false,
      inspectFailure: () => undefined,
      primaryAction: () => ({ disabled: false, run: () => undefined }),
      loadCatalog: vi.fn(async () => undefined),
      inspect: inspectView,
      selectItem: vi.fn(),
    } as unknown as PluginView
    return { view, api, refresh, inspectView }
  }

  it('surfaces a consolidated Channel Suite card for multiple channel packages and runs per-package review/install', async () => {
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
      installed: [installedFeishu],
      previewsBySourceRef: {
        [dingtalk.source.ref]: dingtalkPreview,
        [wecom.source.ref]: wecomPreview,
      },
    })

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
      expect(api.install).toHaveBeenCalledTimes(2)
      expect(api.install).toHaveBeenNthCalledWith(1, dingtalk.source, dingtalk.integrity)
      expect(api.install).toHaveBeenNthCalledWith(2, wecom.source, wecom.integrity)
      expect(api.trust).toHaveBeenCalledTimes(2)
      expect(api.trust).toHaveBeenNthCalledWith(1, dingtalk.id, dingtalk.integrity, 'b'.repeat(64))
      expect(api.trust).toHaveBeenNthCalledWith(2, wecom.id, wecom.integrity, 'c'.repeat(64))
      expect(api.enable).toHaveBeenCalledTimes(2)
      expect(api.enable).toHaveBeenNthCalledWith(1, dingtalk.id)
      expect(api.enable).toHaveBeenNthCalledWith(2, wecom.id)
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
      expect(inspectView).toHaveBeenCalledWith(slackSource, 'install', expect.anything())
    } finally {
      await act(async () => root.unmount())
    }
  })
})
