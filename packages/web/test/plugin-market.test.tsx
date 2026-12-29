/** @vitest-environment happy-dom */

import type {
  PackageCatalogDescriptor,
  PackageCatalogPage,
  PackageInstalledDescriptor,
  PackageSource,
  SkillDescriptor,
} from '@agnes/protocol'
import type { SkillFeedEntry } from '@agnes/resource-control-web/types'
import { PushStack } from '@agnes/web-ui'
import { act, createElement, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CHANNELS_CHANGED, PLUGINS_INVALIDATED } from '../src/pages/channel-model.js'
import type { PluginView } from '../src/pages/plugins/admin-view.js'
import { catalogCategories, groupCatalog } from '../src/pages/plugins/catalog-order.js'
import { inspectSuiteMember } from '../src/pages/plugins/channel-suite-model.js'
import type { CommunityRepository } from '../src/pages/plugins/community-market.js'
import { catalogGroups, communityRows, marketEntries } from '../src/pages/plugins/market-list.js'
import { marketDisplayName, marketVersion } from '../src/pages/plugins/market-presentation.js'
import { MarketTab } from '../src/pages/plugins/market-tab.js'
import {
  buildInstalledSkillLookup,
  recordMarketSkillVersion,
  skillNeedsUpdate,
} from '../src/pages/plugins/skill-feed-match.js'
import { SkillMarketTab } from '../src/pages/plugins/skill-market-view.js'
import type { useSkillMarket } from '../src/pages/plugins/use-skill-market.js'

import {
  channelCatalogEntry,
  createMarketHarness,
  makePreview,
  marketButton,
} from './plugin-market-helpers.js'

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
      expect(host.querySelectorAll('[data-testid="community-card"] .market-scenario')).toHaveLength(0)
      expect(host.querySelector('[data-testid="channel-suite-card"] .market-scenario')).not.toBeNull()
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

  it('preserves IME composition text across microtask-bridged renders and defers catalog search until compositionend', async () => {
    const feishu = channelCatalogEntry('feishu', 'Feishu', '1')
    const { view } = createMarketHarness({ catalog: [feishu] })
    const loadedQueries: string[] = []
    const flushMicrotask = () => new Promise<void>((resolve) => queueMicrotask(resolve))
    let notifyAsyncRender: (() => void) | undefined
    view.render = () => {
      queueMicrotask(() => notifyAsyncRender?.())
    }
    view.loadCatalog = vi.fn(async () => {
      loadedQueries.push(view.query)
      Object.assign(view.state, { catalog: view.query ? [] : [feishu] })
      view.render()
    })

    function AsyncAdminHost() {
      const [, setTick] = useState(0)
      notifyAsyncRender = () => setTick((n) => n + 1)
      return createElement(
        PushStack,
        { rootTitle: 'Market' },
        createElement(MarketTab, { view, t: (k) => k }),
      )
    }

    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set
    try {
      await act(async () => root.render(createElement(AsyncAdminHost)))
      const search = host.querySelector<HTMLInputElement>('#market-plugin-search')
      expect(search).not.toBeNull()
      if (!search) return

      // Start Chinese IME composition and type unfinished pinyin "d's".
      act(() => {
        search.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
        setValue?.call(search, "d's")
        search.dispatchEvent(new Event('input', { bubbles: true }))
      })
      // React must NOT revert input.value synchronously via restoreControlledState() before microtasks run.
      expect(search.value).toBe("d's")
      await act(async () => {
        await flushMicrotask()
      })
      expect(search.value).toBe("d's")
      expect(loadedQueries).toEqual([])

      // Commit final Chinese text on compositionend (Chrome order: input -> compositionend).
      await act(async () => {
        setValue?.call(search, '颠三倒四')
        search.dispatchEvent(new Event('input', { bubbles: true }))
        search.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '颠三倒四' }))
        await flushMicrotask()
      })
      expect(search.value).toBe('颠三倒四')
      expect(view.query).toBe('颠三倒四')
      expect(loadedQueries).toEqual(['颠三倒四'])

      // Cancelling a follow-up composition back to the committed text must not fire a redundant search.
      await act(async () => {
        search.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
        setValue?.call(search, "颠三倒四d's")
        search.dispatchEvent(new Event('input', { bubbles: true }))
        setValue?.call(search, '颠三倒四')
        search.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '' }))
        await flushMicrotask()
      })
      expect(search.value).toBe('颠三倒四')
      expect(loadedQueries).toEqual(['颠三倒四'])

      // Firefox/Safari order (compositionend -> trailing input) must commit once without double-firing.
      await act(async () => {
        search.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
        setValue?.call(search, '工具')
        search.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '工具' }))
        search.dispatchEvent(new Event('input', { bubbles: true }))
        await flushMicrotask()
      })
      expect(search.value).toBe('工具')
      expect(view.query).toBe('工具')
      expect(loadedQueries).toEqual(['颠三倒四', '工具'])

      // External reset via Clear Filters must still sync the input back to empty.
      const clearButton = host.querySelector<HTMLButtonElement>('[data-testid="market-clear"]')
      expect(clearButton).not.toBeNull()
      await act(async () => {
        clearButton?.click()
        await flushMicrotask()
      })
      expect(search.value).toBe('')
      expect(view.query).toBe('')
      expect(loadedQueries).toEqual(['颠三倒四', '工具', ''])
    } finally {
      await act(async () => root.unmount())
    }
  })

  it('ranks title and package matches ahead of summary hits across official and community plugins', async () => {
    const officialMemory: PackageCatalogDescriptor = {
      ...channelCatalogEntry('memory-file', 'Workspace Preferences', '1'),
      id: '@agnes/memory-file',
      provides: ['tool'],
      metadata: {
        displayName: 'Workspace Preferences',
        summary: 'Keep reviewed workspace preferences for future sessions.',
        description: 'Keep reviewed workspace preferences for future sessions.',
        locales: {
          'zh-CN': {
            displayName: '工作区偏好',
            summary: '在本地文件中保留经审核的工作区偏好供后续会话使用。',
          },
        },
      },
    }
    const officialContrib: PackageCatalogDescriptor = {
      ...channelCatalogEntry('suite-tool', 'Operations Helper', '1'),
      id: '@agnes/ops-helper',
      provides: ['tool'],
      contributions: [{ kind: 'skill', id: 'posttrain-runner', path: 'skills/posttrain-runner' }],
      metadata: {
        displayName: 'Operations Helper',
        summary: 'General operations helper.',
        description: 'General operations helper.',
      },
    }
    const makeCommunity = (
      id: string,
      overrides: Partial<CommunityRepository> = {},
    ): CommunityRepository => ({
      id,
      name: id,
      fullName: `acme/${id.replace(/^@[^/]+\//, '')}`,
      description: 'Community plugin',
      author: 'acme',
      versions: [
        {
          version: '1.0.0',
          source: { type: 'git', ref: `git:https://github.com/acme/demo.git#${'a'.repeat(40)}` },
          compatibility: { kind: 'declared-compatible', range: '^0.1.0' },
          provides: ['tool'],
        },
      ],
      ...overrides,
    })

    const pentester = makeCommunity('agh-pentester', {
      title: { en: 'agh-pentester', 'zh-CN': 'agh-pentester' },
      summary: { en: 'Pentest workbench', 'zh-CN': '复核通过后生成报告' },
      description: 'Pentest workbench',
    })
    const posttrain = makeCommunity('@agh/posttrain-plugin', {
      fullName: 'AgnesAI-Labs/agh-app-posttrain',
      title: { en: 'AGH Post-training', 'zh-CN': 'AGH 后训练' },
      summary: { en: 'Fine-tune models on your data.', 'zh-CN': '用自己的数据微调模型。' },
      description: 'Fine-tune models on your data.',
    })

    const groups = catalogGroups({
      catalog: [officialMemory],
      installed: [],
      source: '',
      kind: '',
      unknown: false,
    })
    const communityZh = communityRows({
      items: [pentester, posttrain],
      source: '',
      query: '后',
      kind: '',
      unknown: false,
    })
    const { entries: zhEntries } = marketEntries(groups, communityZh, new Map(), true, true, '后', 'zh-CN')
    expect([...zhEntries.keys()]).toEqual([
      'community:@agh/posttrain-plugin',
      'official:@agnes/memory-file',
      'community:agh-pentester',
    ])

    // Cross-locale matching: Chinese title matches regardless of locale, English title matches too.
    expect(
      communityRows({
        items: [posttrain],
        source: '',
        query: '后训练',
        kind: '',
        unknown: false,
      }).map((row) => row.id),
    ).toEqual(['@agh/posttrain-plugin'])
    expect(
      communityRows({
        items: [posttrain],
        source: '',
        query: 'Post-training',
        kind: '',
        unknown: false,
      }).map((row) => row.id),
    ).toEqual(['@agh/posttrain-plugin'])

    // 5-tier relevance ordering: exact > prefix > title contains (earlier offset first) > secondary > summary only.
    const tierSummary = makeCommunity('summary-only', {
      title: { en: 'Workbench Helper' },
      summary: { en: 'Helps posttrain workflows' },
      description: 'Helps posttrain workflows',
    })
    const tierAuthor = makeCommunity('author-match', {
      title: { en: 'Model Lab' },
      author: 'posttrain-team',
      fullName: 'posttrain-team/model-lab',
    })
    const tierLaterTitle = makeCommunity('later-title', {
      title: { en: 'Super Long Posttrain Suite' },
    })
    const tierEarlierTitle = makeCommunity('earlier-title', {
      title: { en: 'My Posttrain' },
    })
    const tierPrefix = makeCommunity('@agh/posttrain-plugin', {
      title: { en: 'AGH Post-training' },
    })
    const tierExact = makeCommunity('@org/posttrain', {
      title: { en: 'Tools' },
    })
    const contribGroups = catalogGroups({
      catalog: [officialContrib],
      installed: [],
      source: '',
      kind: '',
      unknown: false,
    })
    const rankedCommunity = communityRows({
      items: [tierSummary, tierAuthor, tierLaterTitle, tierEarlierTitle, tierPrefix, tierExact],
      source: '',
      query: 'posttrain',
      kind: '',
      unknown: false,
    })
    const { entries: tiered } = marketEntries(
      contribGroups,
      rankedCommunity,
      new Map(),
      true,
      true,
      'posttrain',
      'en',
    )
    expect([...tiered.keys()]).toEqual([
      'community:@org/posttrain',
      'community:@agh/posttrain-plugin',
      'community:earlier-title',
      'community:later-title',
      'official:@agnes/ops-helper',
      'community:author-match',
      'community:summary-only',
    ])

    // Empty and whitespace-only queries with active non-search filters preserve official-before-community ordering.
    const { entries: emptyQuery } = marketEntries(groups, [posttrain], new Map(), true, true, '', 'zh-CN')
    expect([...emptyQuery.keys()]).toEqual(['official:@agnes/memory-file', 'community:@agh/posttrain-plugin'])
    const { entries: blankQuery } = marketEntries(groups, [posttrain], new Map(), true, true, '   ', 'zh-CN')
    expect([...blankQuery.keys()]).toEqual(['official:@agnes/memory-file', 'community:@agh/posttrain-plugin'])

    // Rendered MarketTab wires query into ranking and keeps featured from outranking title hits.
    const { view } = createMarketHarness({
      catalog: [officialMemory],
      community: {
        state: 'ready',
        error: null,
        lastSuccessAt: '2026-12-29T00:00:00.000Z',
        nextAttemptAt: null,
        totalReported: 2,
        items: [pentester, posttrain],
        featured: ['official:@agnes/memory-file'],
      },
    })
    view.state.communityVersion = 4
    view.query = '后'
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    try {
      await act(async () => root.render(createElement(MarketTab, { view, t: (k) => k })))
      const cardKeys = Array.from(host.querySelectorAll('footer [data-market-pin]'), (node) =>
        node.getAttribute('data-market-pin'),
      )
      expect(cardKeys).toEqual([
        'community:@agh/posttrain-plugin',
        'official:@agnes/memory-file',
        'community:agh-pentester',
      ])
    } finally {
      await act(async () => root.unmount())
      host.remove()
    }
  })
})
