/** @vitest-environment happy-dom */

import type { SkillDescriptor } from '@agnes/protocol'
import type { McpMarketEntry, McpServerDescriptor, SkillFeedEntry } from '@agnes/resource-control-web/types'
import { PushStack } from '@agnes/web-ui'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PluginView } from '../src/pages/plugins/admin-view.js'
import { catalogCategories, groupCatalog } from '../src/pages/plugins/catalog-order.js'
import { pickRecommendedItems } from '../src/pages/plugins/market-recommendations.js'
import { mcpDefinitionOf, mcpInstallCommand } from '../src/pages/plugins/mcp-market-logic.js'
import { PluginsTab } from '../src/pages/plugins/plugins-tab.js'
import {
  buildInstalledSkillLookup,
  recordMarketSkillVersion,
  skillNeedsUpdate,
} from '../src/pages/plugins/skill-feed-match.js'
import { SkillMarketTab } from '../src/pages/plugins/skill-market-view.js'
import {
  installMcpMarketEntry,
  type McpMarketOpsApi,
  removeMcpMarketServer,
  type useMcpMarket,
} from '../src/pages/plugins/use-mcp-market.js'
import type { useSkillMarket } from '../src/pages/plugins/use-skill-market.js'

afterEach(() => document.body.replaceChildren())

describe('marketplace pure helpers', () => {
  it('picks recommended items preferring declared recommendCards sorted by sort over category fallback', () => {
    const items = [
      { id: 'a', category: 'business', sort: 3 },
      { id: 'b', category: 'business', sort: 2, recommendCards: ['plugin-business'] },
      { id: 'c', category: 'productivity', sort: 1, recommendCards: ['plugin-business'] },
      { id: 'd', category: 'business' },
    ]
    expect(pickRecommendedItems(items, 'business', 'plugin-business').map((i) => i.id)).toEqual(['c', 'b'])
    expect(pickRecommendedItems(items, 'business', 'other-card').map((i) => i.id)).toEqual(['a', 'b'])
  })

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

  it('builds MCP server definitions for stdio env and http bearer/header bindings', () => {
    const stdioEntry: McpMarketEntry = {
      id: 'apify',
      name: 'Apify',
      description: { en: 'Actors' },
      transport: { kind: 'stdio', executable: 'npx', args: ['-y', '@apify/actors-mcp-server'] },
      env: [{ name: 'APIFY_TOKEN', required: true }],
      headers: [],
    }
    expect(mcpInstallCommand(stdioEntry)).toBe('npx -y @apify/actors-mcp-server')
    expect(
      mcpDefinitionOf(stdioEntry, { APIFY_TOKEN: 'secret://local/apify' }, { platform: 'darwin' }),
    ).toMatchObject({
      serverId: 'apify',
      sandboxProfile: 'network',
      secretBinding: { kind: 'stdio-env', env: { APIFY_TOKEN: 'secret://local/apify' } },
    })
    expect(
      mcpDefinitionOf(stdioEntry, { APIFY_TOKEN: 'secret://local/apify' }, { platform: 'win32' }),
    ).toMatchObject({
      serverId: 'apify',
      sandboxProfile: 'off-with-warning',
    })

    const httpEntry: McpMarketEntry = {
      id: 'remote',
      name: 'Remote',
      description: { en: 'Remote HTTP' },
      transport: { kind: 'http', url: 'https://mcp.example.com/mcp' },
      env: [],
      headers: [{ name: 'Authorization', required: true }],
    }
    expect(mcpDefinitionOf(httpEntry, { Authorization: 'secret://local/remote' })).toMatchObject({
      serverId: 'remote',
      secretBinding: { kind: 'http-bearer', credentialRef: 'secret://local/remote' },
    })
  })
})

describe('PluginsTab dual-segment market and installed view', () => {
  const sampleEntries: McpMarketEntry[] = [
    {
      id: 'fetch',
      name: 'Fetch',
      description: { en: 'Web fetch', 'zh-CN': '网页抓取' },
      transport: { kind: 'stdio', executable: 'uvx', args: ['mcp-server-fetch'] },
      env: [],
      headers: [],
      category: 'business',
      categoryLabel: { en: 'Business', 'zh-CN': '商业运营' },
      recommendCards: ['plugin-business'],
      sort: 1,
    },
  ]
  const sampleServer = {
    serverId: 'fetch',
    displayName: 'Fetch',
    revision: 'rev-1',
    desired: 'enabled',
    actual: 'ready',
    trust: 'trusted',
  } as unknown as McpServerDescriptor

  const makeView = () =>
    ({
      tab: 'discover',
      query: '',
      queryRaw: '',
      kind: '',
      locale: { getSnapshot: () => 'zh-CN' },
      state: {
        loading: false,
        inventoryAuthoritative: true,
        installed: [],
        catalog: [],
        operations: new Map(),
        community: {
          state: 'ready',
          items: [],
          lastSuccessAt: null,
          nextAttemptAt: null,
          error: null,
          totalReported: 0,
        },
      },
      can: () => true,
      canEffect: () => true,
      filteredInstalled: () => [],
      refreshCommunity: vi.fn(async () => undefined),
      render: vi.fn(),
      t: (k: string) => k,
      purposeText: (k: string) => k,
      primaryAction: () => ({ disabled: false, run: vi.fn() }),
      inspecting: () => false,
      inspectFailure: () => undefined,
      packageBusy: () => false,
      runtimeState: () => undefined,
      presentationOf: () => undefined,
      surfaceLinks: () => [],
      detailActions: () => [],
      selectItem: vi.fn(),
      confirmEnable: vi.fn(),
      confirmDisable: vi.fn(),
      loadCatalog: vi.fn(),
    }) as unknown as PluginView

  const makeMcp = (servers: McpServerDescriptor[] = []): ReturnType<typeof useMcpMarket> => ({
    state: {
      entries: sampleEntries,
      marketStatus: 'ok',
      servers,
      loading: false,
    },
    canManage: true,
    load: vi.fn(async () => undefined),
    install: vi.fn(async () => undefined),
    toggle: vi.fn(async () => undefined),
    remove: vi.fn(async () => undefined),
  })

  it('defaults to plugin market segment and renders recommendation cards and categorized MCP entries', async () => {
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    try {
      await act(async () => {
        root.render(
          createElement(
            PushStack,
            { rootTitle: 'Plugins' },
            createElement(PluginsTab, {
              view: makeView(),
              t: (k: string) => k,
              summaries: {},
              mcp: makeMcp(),
            }),
          ),
        )
      })
      expect(host.querySelector('[data-testid="plugins-segment-toolbar"]')).not.toBeNull()
      expect(host.querySelector('[data-testid="market-recommend-card"]')).not.toBeNull()
      expect(host.querySelector('[data-testid="mcp-market-card"]')?.textContent).toContain('Fetch')
    } finally {
      await act(async () => root.unmount())
    }
  })

  it('renders installed MCP servers alongside built-in capabilities on the installed segment', async () => {
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    try {
      await act(async () => {
        root.render(
          createElement(
            PushStack,
            { rootTitle: 'Plugins' },
            createElement(PluginsTab, {
              view: makeView(),
              t: (k: string) => k,
              summaries: {},
              segment: 'installed',
              mcp: makeMcp([sampleServer]),
            }),
          ),
        )
      })
      expect(host.querySelector('[data-testid="plugin-capability-settings"]')).not.toBeNull()
      expect(host.querySelector('[data-testid="installed-mcp-card"]')?.textContent).toContain('Fetch')
    } finally {
      await act(async () => root.unmount())
    }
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

  it('renders skill market recommendations, categorized cards and switches to installed panel', async () => {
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

describe('MCP market install rollback and safe removal', () => {
  it('rolls back newly created server and credentials when enable fails on first install', async () => {
    const calls: string[] = []
    let desired: 'enabled' | 'disabled' = 'disabled'
    let exists = false
    const api: McpMarketOpsApi = {
      mcpCreate: vi.fn(async () => {
        calls.push('create')
        exists = true
        return { operationId: 'op-create', state: 'received' as const }
      }),
      mcpGet: vi.fn(async (serverId) => {
        if (!exists) throw new Error('MCP_NOT_FOUND')
        return {
          serverId,
          displayName: 'Beads',
          revision: 'rev-1',
          desired,
          actual: desired === 'enabled' ? 'unavailable' : 'disabled',
          trust: 'trusted',
        } as unknown as McpServerDescriptor
      }),
      mcpTrust: vi.fn(async () => {
        calls.push('trust')
        return { operationId: 'op-trust', state: 'received' as const }
      }),
      mcpEnable: vi.fn(async () => {
        calls.push('enable')
        desired = 'enabled'
        return { operationId: 'op-enable', state: 'received' as const }
      }),
      mcpDisable: vi.fn(async () => {
        calls.push('disable')
        desired = 'disabled'
        return { operationId: 'op-disable', state: 'received' as const }
      }),
      mcpRemove: vi.fn(async () => {
        calls.push('remove')
        if (desired === 'enabled') throw new Error('RESOURCE_REMOVE_BLOCKED')
        exists = false
        return { operationId: 'op-remove', state: 'received' as const }
      }),
      operation: vi.fn(async (operationId) => {
        if (operationId === 'op-enable') {
          return {
            operationId,
            state: 'failed' as const,
            lastSafeError: { code: 'MCP_STDIO_RUNTIME_UNAVAILABLE', message: 'uvx not found' },
          } as never
        }
        return { operationId, state: 'succeeded' as const } as never
      }),
    }
    const deletedCreds: string[] = []
    const creds = {
      create: vi.fn(async () => ({ id: 'cred-1' }) as never),
      delete: vi.fn(async ({ id }: { id: string }) => {
        deletedCreds.push(id)
        return { deleted: true } as never
      }),
    }
    const entry: McpMarketEntry = {
      id: 'beads',
      name: 'Beads',
      description: { en: 'Beads' },
      transport: { kind: 'stdio', executable: 'uvx', args: ['beads-mcp'] },
      env: [{ name: 'TOKEN', required: true }],
      headers: [],
    }
    await expect(
      installMcpMarketEntry(
        api,
        creds,
        ['mcp.manage', 'mcp.trust', 'mcp.activate'],
        entry,
        { TOKEN: 'abc' },
        {
          pollDelays: [0],
          enableDelays: [0],
        },
      ),
    ).rejects.toThrow('uvx not found')
    expect(calls).toEqual(['create', 'trust', 'enable', 'disable', 'remove'])
    expect(exists).toBe(false)
    expect(deletedCreds).toEqual(['cred-1'])

    // Direct removal of an enabled server also reads fresh state, disables first, then removes.
    exists = true
    desired = 'enabled'
    calls.length = 0
    await removeMcpMarketServer(api, 'beads', [0])
    expect(calls).toEqual(['disable', 'remove'])
    expect(exists).toBe(false)
  })
})
