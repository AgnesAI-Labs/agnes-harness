/** @vitest-environment happy-dom */

import type {
  PackageCatalogDescriptor,
  PackageCatalogPage,
  PackageDocsGetParams,
  PackageInstalledDescriptor,
  SkillImportResult,
} from '@agnes/protocol'
import { mountPluginAdmin, type PluginAdminViewContext } from '@agnes/web-admin/admin/plugins/admin'
import { ADMIN_FEATURES, type AdminContext } from '@agnes/web-admin/admin/plugins/types'
import * as webUI from '@agnes/web-ui'
import { PushStack, SkillDetailContent, setAdvancedSettingsShown } from '@agnes/web-ui'
import { act, createElement } from 'react'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RemoveConnection } from '../src/pages/channel-remove.js'
import type { ChannelGroup, ManagedInstance } from '../src/pages/channel-types.js'
import type { HomePageData } from '../src/pages/host.js'
import type { PluginView } from '../src/pages/plugins/admin-view.js'
import { compareSemver, resolveCommunityInstallState } from '../src/pages/plugins/community-install-state.js'
import { ComputerPage, ComputerRow } from '../src/pages/plugins/computer-control.js'
import { ExternalOperationResult } from '../src/pages/plugins/external-operation-result.js'
import { MarketTab } from '../src/pages/plugins/market-tab.js'
import { pluginsPageCatalog } from '../src/pages/plugins/page-locale.js'
import { isBusinessAgent, orderInstalled, PluginsTab } from '../src/pages/plugins/plugins-tab.js'
import {
  CAPABILITIES,
  PLUGIN_TABS,
  type PluginPage,
  plainPluginsAddress,
  pluginPage,
  pluginPageId,
  pluginPageTab,
  pluginsRoute,
} from '../src/pages/plugins/route.js'
import { SkillFolders } from '../src/pages/plugins/skill-folders.js'
import { SkillInstallDialog, skillImportReason } from '../src/pages/plugins/skill-import.js'
import { skillImportDiagnostics } from '../src/pages/plugins/skill-import-diagnostics.js'

afterEach(() => document.body.replaceChildren())

async function choosePluginOption(control: Element | null | undefined, label: string) {
  const combo = control?.querySelector<HTMLElement>('[role="combobox"]')
  if (!combo) throw new Error('Missing plugin selector')
  await act(async () => combo.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })))
  const list = document.getElementById(combo.getAttribute('aria-controls') ?? '')
  const option = [...(list?.querySelectorAll<HTMLElement>('[role="option"]') ?? [])].find(
    (entry) => entry.textContent === label,
  )
  if (!option) throw new Error(`Missing option: ${label}`)
  await act(async () => option.click())
  expect(combo.getAttribute('aria-expanded')).toBe('false')
}

it('names the refused attachment and the description limit in the import reason', () => {
  const t = (key: string, vars?: Readonly<Record<string, string | number>>) =>
    vars ? `${key} ${JSON.stringify(vars)}` : key
  expect(skillImportReason(t, 'SKILL_FILE_REFUSED', { file: 'notes/Quick Start (1).vue' })).toBe(
    'skill.import.unsupportedFile {"file":"notes/Quick Start (1).vue"}',
  )
  expect(skillImportReason(t, 'SKILL_FILE_REFUSED', { file: 'blob.txt', actual: 9, limit: 8 })).toContain(
    '"actual":9',
  )
  expect(
    skillImportReason(t, 'SKILL_DESCRIPTION_TOO_LONG', {
      file: 'SKILL.md',
      field: 'description',
      actual: 2049,
      limit: 2048,
    }),
  ).toContain('"actual":2049')
  expect(
    skillImportReason(t, 'SKILL_DOCUMENT_PROFILE_UNSUPPORTED', { file: 'SKILL.md', field: 'allowed-tools' }),
  ).toContain('allowed-tools')
  expect(skillImportReason((key) => key, 'SKILL_FILE_REFUSED')).toBe('skill.import.failed')
  expect(
    skillImportReason(t, 'SKILL_SIZE_LIMIT', { file: 'nested/layer', actual: 16, limit: 15, unit: 'depth' }),
  ).toContain('skill.import.measure.depth')
  expect(
    skillImportReason(t, 'SKILL_PATH_INVALID', { file: 'notes/a..b.bin', actual: 519, limit: 512 }),
  ).toContain('notes/a..b.bin')
})

it.each([
  {
    label: 'depth',
    message: 'SKILL_SIZE_LIMIT',
    diagnostic: { file: 'nested/layer', actual: 16, limit: 15, unit: 'depth' as const },
    text: 'nested/layer is 16 directories deep. The limit is 15.',
  },
  {
    label: 'path',
    message: 'SKILL_PATH_INVALID',
    diagnostic: { file: 'notes/a..b.bin', actual: 519, limit: 512, unit: 'path' as const },
    text: 'notes/a..b.bin is 519 characters. The limit is 512.',
  },
])('renders the $label measure through the skill check poll', async ({ message, diagnostic, text }) => {
  vi.useFakeTimers()
  const skillImport = vi
    .fn()
    .mockResolvedValueOnce({ state: 'running', proposalId: 'skill-measure', phase: 'validating' })
    .mockResolvedValueOnce({ state: 'failed', phase: 'validating', message, diagnostic })
  const view = { api: { skillImport } } as unknown as PluginView
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const catalog = skillImportDiagnostics.en
  const t = (key: string, vars?: Readonly<Record<string, string | number>>) => {
    const template = catalog[key as keyof typeof catalog] ?? key
    if (!vars) return template
    return Object.entries(vars).reduce(
      (line, [name, value]) => line.replaceAll(`{${name}}`, String(value)),
      template,
    )
  }
  try {
    flushSync(() =>
      root.render(
        createElement(SkillInstallDialog, {
          view,
          initialSource: 'git:https://github.com/owner/repository.git',
          t,
          onClose: vi.fn(),
        }),
      ),
    )
    await act(async () => undefined)
    await act(async () => vi.advanceTimersByTimeAsync(300))
    expect(host.textContent).toContain(text)
    expect(host.textContent).not.toContain('/Users/')
    expect(host.textContent).not.toContain('\\')
  } finally {
    flushSync(() => root.unmount())
    vi.useRealTimers()
  }
})

it('confirms robot unbinding, requests native approval and retries the same uncertain operation', async () => {
  const host = document.body.appendChild(document.createElement('div')),
    root = createRoot(host)
  const requestProfileApproval = vi.fn(),
    onPending = vi.fn()
  const call = vi
    .fn()
    .mockRejectedValueOnce(Object.assign(new Error('connection changed'), { code: 'REVISION_CONFLICT' }))
    .mockResolvedValueOnce({ receipt: { state: 'approval-required' } })
    .mockRejectedValueOnce(new Error('lost response'))
    .mockResolvedValueOnce({ receipt: { state: 'completed' } })
  const data = { call, requestProfileApproval } as unknown as HomePageData
  const group = {
    provider: { extension: 'plugin/example' },
    configurationRevision: 'revision',
  } as ChannelGroup
  const row = { id: 'bot', version: 7 } as ManagedInstance
  const button = (text: string) =>
    [...document.querySelectorAll<HTMLButtonElement>('button')]
      .filter((entry) => entry.textContent === text)
      .at(-1)!
  try {
    await act(async () =>
      root.render(
        createElement(RemoveConnection, { data, group, row, zh: false, disabled: false, onPending }),
      ),
    )
    await act(async () => host.querySelector<HTMLButtonElement>('button')!.click())
    expect(call).not.toHaveBeenCalled()
    expect(document.body.textContent).toContain('Existing conversations and saved credentials are kept')
    await act(async () => button('Cancel').click())
    expect(call).not.toHaveBeenCalled()
    await act(async () => host.querySelector<HTMLButtonElement>('button')!.click())
    await act(async () => button('Unbind bot').click())
    expect(document.body.textContent).toContain('The connection changed')
    await act(async () =>
      root.render(
        createElement(RemoveConnection, {
          data,
          group: { ...group, configurationRevision: 'new-revision' },
          row: { ...row, version: 8 },
          zh: false,
          disabled: false,
          onPending,
        }),
      ),
    )
    await act(async () => button('Unbind bot').click())
    expect(requestProfileApproval).toHaveBeenCalledWith({ state: 'approval-required' })
    await act(async () => button('Continue unbinding').click())
    expect(document.body.textContent).toContain('Unbinding is unconfirmed')
    await act(async () => button('Continue unbinding').click())
    expect(call).toHaveBeenCalledTimes(4)
    expect(call.mock.calls[1]).toEqual(call.mock.calls[2])
    expect(call.mock.calls[1]).toEqual(call.mock.calls[3])
    expect(call.mock.calls[1]).toMatchObject([
      'channels.remove',
      { instanceId: 'bot', expectedVersion: 8, configurationRevision: 'new-revision' },
    ])
    expect(call.mock.calls[0]?.[1]?.operationId).not.toBe(call.mock.calls[1]?.[1]?.operationId)
    expect(onPending).toHaveBeenLastCalledWith(false)
  } finally {
    await act(async () => root.unmount())
  }
})

it.each(['failed', 'skipped'] as const)('shows persisted partial capability results (%s)', (status) => {
  const host = document.body.appendChild(document.createElement('div')),
    root = createRoot(host)
  const activation: NonNullable<SkillImportResult['activation']> = {
    digest: 'a'.repeat(64),
    enable: true,
    expiresAt: '2099-01-01T00:00:00Z',
    environment: [],
    issues: [],
    warnings: [],
    resources: [
      {
        kind: 'mcp',
        resourceId: 'mcp/rea',
        name: 'rea',
        revision: 'b'.repeat(64),
        desired: 'disabled',
        trust: 'untrusted',
      },
      {
        kind: 'skill',
        resourceId: 'skill/companion',
        name: 'CLI companion',
        revision: 'c'.repeat(64),
        desired: 'disabled',
        trust: 'untrusted',
      },
    ],
    outcomes: [
      { resourceId: 'mcp/rea', status, code: 'MCP_LOCAL_ENTRY_MISSING' },
      { resourceId: 'skill/companion', status: 'succeeded' },
    ],
  }
  const t = (key: string, vars: Readonly<Record<string, string | number>> = {}) =>
    Object.entries(vars).reduce(
      (value, [name, item]) => value.replaceAll(`{${name}}`, String(item)),
      pluginsPageCatalog.en[key] ?? key,
    )
  try {
    flushSync(() => root.render(createElement(ExternalOperationResult, { activation, t })))
    expect(host.textContent).toContain('Partially completed')
    expect(host.textContent).toContain('1/2')
    expect(host.textContent).toContain('CLI companion')
    expect(host.textContent).toContain(status === 'failed' ? 'Failed' : 'Skipped')
    expect(host.textContent).toContain('The declared local MCP entry file is missing')
    expect(host.textContent).not.toContain('All 2')
    activation.outcomes![0] = { resourceId: 'mcp/rea', status: 'succeeded' }
    flushSync(() => root.render(createElement(ExternalOperationResult, { activation, t })))
    expect(host.textContent).toContain('All 2')
    expect(host.textContent).not.toContain('MCP_LOCAL_ENTRY_MISSING')
  } finally {
    flushSync(() => root.unmount())
    host.remove()
  }
})

it('keeps skill folders read-only until the page permits configuration writes', async () => {
  const config = {
    rulesEnabled: true,
    timeEnabled: true,
    timeZone: 'UTC',
    customSkillRoots: ['/synthetic/skills'],
    refreshIntervalMs: 1000,
    maxBytes: 4096,
    maxSourceBytes: 1024,
    instructionFiles: [],
    localInstructionFiles: [],
  }
  const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ config, workspaces: [] }))
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const props = { t: (key: string) => key, onSaved: vi.fn(), canSave: false }
  try {
    flushSync(() => root.render(createElement(SkillFolders, props)))
    const field = () => host.querySelector<HTMLTextAreaElement>('#skill-folders-paths')
    await vi.waitFor(() => expect(field()?.value).toBe('/synthetic/skills'))
    expect(field()?.disabled).toBe(true)
    expect(host.querySelector<HTMLButtonElement>('[data-testid="skill-folders-save"]')?.disabled).toBe(true)
    flushSync(() => root.render(createElement(SkillFolders, { ...props, canSave: true })))
    expect(field()?.disabled).toBe(false)
  } finally {
    flushSync(() => root.unmount())
    fetcher.mockRestore()
  }
})

describe('plugins page route', () => {
  it('reads the tab, and a built-in capability page under the plugins tab', () => {
    expect(pluginsRoute(undefined)).toEqual({ tab: 'plugins' })
    for (const tab of PLUGIN_TABS) expect(pluginsRoute({ tab })).toEqual({ tab })
    for (const capability of CAPABILITIES)
      expect(pluginsRoute({ tab: `plugins.${capability}` })).toEqual({ tab: 'plugins', capability })
  })

  it('lists only the built-ins that are not configured in settings', () => {
    expect(CAPABILITIES).toEqual(['search', 'subagents'])
    expect(pluginsRoute({ tab: 'plugins.computer-use' })).toEqual({ tab: 'plugins' })
    expect(pluginPage('computer-use')).toBeUndefined()
  })

  it('sends an old link to a capability that moved into settings to the settings page that holds it', () => {
    expect(pluginsRoute({ tab: 'plugins.execution' })).toEqual({ tab: 'plugins', settings: 'models' })
    expect(pluginsRoute({ tab: 'plugins.memory' })).toEqual({ tab: 'plugins', settings: 'general' })
    expect(pluginsRoute({ tab: 'plugins.context' })).toEqual({ tab: 'plugins', settings: 'general' })
    // Only the old capability ids move; a lookalike from the object prototype does not.
    expect(pluginsRoute({ tab: 'plugins.toString' })).toEqual({ tab: 'plugins' })
  })

  it('falls back to the plugins tab for anything it does not know', () => {
    for (const tab of ['discover', 'plugins.unknown', '', 7, null])
      expect(pluginsRoute({ tab })).toEqual({ tab: 'plugins' })
  })
})

describe('plugins page pushed pages', () => {
  const pages: readonly PluginPage[] = [
    { kind: 'capability', id: 'search' },
    { kind: 'plugin', id: '@agnes/plugin-attachments' },
    { kind: 'market', id: 'fde-crm' },
    { kind: 'skill', id: 'skill:workspace:review' },
    { kind: 'mcp', id: 'github' },
    { kind: 'review', id: 'cand-1' },
    { kind: 'run', id: 'knowledge-qa' },
    { kind: 'add-plugin' },
    { kind: 'install', id: '@agnes-examples/dag-loop' },
    { kind: 'add-mcp' },
    { kind: 'operations' },
    { kind: 'search-engine' },
  ]

  it('names each page by one route segment and reads it back', () => {
    for (const page of pages) expect(pluginPage(pluginPageId(page))).toEqual(page)
    expect(pluginPageId({ kind: 'plugin', id: 'a' })).toBe('plugin:a')
    expect(pluginPageId({ kind: 'add-mcp' })).toBe('add-mcp')
    // A package id keeps its `/`: the address encodes each level on its own.
    expect(pluginPageId({ kind: 'plugin', id: '@agnes/plugin-helper' })).toBe('plugin:@agnes/plugin-helper')
    // An id keeps everything after the first colon, so resource ids with colons survive.
    expect(pluginPage('skill:skill:workspace:review')).toEqual({
      kind: 'skill',
      id: 'skill:workspace:review',
    })
  })

  it('does not name a page for a segment it does not know', () => {
    for (const segment of ['', 'plugin:', ':x', 'unknown:x', 'memory', 'execution', 'toString', 'plugin'])
      expect(pluginPage(segment), segment).toBeUndefined()
  })

  it('keeps each page under the tab it is opened from', () => {
    expect(pages.map((page) => pluginPageTab(page))).toEqual([
      'plugins',
      'plugins',
      'market',
      'skills',
      'mcp',
      'review',
      'skills',
      undefined,
      // A review stays under the tab its check was started from.
      undefined,
      'mcp',
      undefined,
      undefined,
    ])
    expect(pluginsRoute({ tab: 'market' })).toEqual({ tab: 'market' })
    expect(pluginsRoute({ tab: 'market', kind: 'channel' })).toEqual({ tab: 'market', kind: 'channel' })
    expect(pluginsRoute({ tab: 'market', kind: 'unknown' })).toEqual({ tab: 'market' })
    expect(pluginsRoute({ tab: 'skills', segment: 'installed' })).toEqual({
      tab: 'skills',
      segment: 'installed',
    })
    expect(pluginPage('skill-market:paper-notes')).toEqual({ kind: 'skill-market', id: 'paper-notes' })
    expect(pluginPageTab({ kind: 'skill-market', id: 'paper-notes' })).toBe('skills')
  })

  it('puts the plain plugins address in place of an old link to a built-in, keeping everything else', () => {
    expect(plainPluginsAddress('http://x/?page=plugins&tab=plugins.search&session=s1#h')).toBe(
      '/?page=plugins&tab=plugins&session=s1#h',
    )
    expect(plainPluginsAddress('http://x/?page=plugins&tab=plugins.search&view=plugin%3Aa')).toBe(
      '/?page=plugins&tab=plugins',
    )
  })
})

describe('plugins page copy', () => {
  it('has the same keys in both languages, and names every tab and capability', () => {
    const en = Object.keys(pluginsPageCatalog.en ?? {}).sort()
    expect(Object.keys(pluginsPageCatalog['zh-CN'] ?? {}).sort()).toEqual(en)
    for (const tab of PLUGIN_TABS) expect(en).toContain(`tab.${tab}`)
    for (const capability of CAPABILITIES)
      for (const part of ['name', 'desc', 'page']) expect(en).toContain(`cap.${capability}.${part}`)
    // What moved into settings leaves no copy behind here.
    for (const prefix of [
      'cap.execution.',
      'cap.memory.',
      'cap.context.',
      'ctx.',
      'exec.',
      'summary.context.',
    ])
      expect(en.filter((key) => key.startsWith(prefix))).toEqual([])
  })
})

describe('plugin grouping', () => {
  const item = (id: string, metadata?: Record<string, unknown>) =>
    ({ id, ...(metadata ? { metadata } : {}) }) as unknown as Parameters<typeof isBusinessAgent>[0]

  it('knows a business agent by its metadata, or by its package scope until the field exists', () => {
    expect(
      isBusinessAgent({
        ...item('@acme/report'),
        agents: [
          {
            ref: 'acme/kit#work',
            launch: { title: { en: 'Work' }, description: { en: 'Work' }, preset: 'safe' },
          },
        ],
      }),
    ).toBe(true)
    expect(isBusinessAgent(item('@agnes-fde/knowledge-qa'))).toBe(false)
    expect(isBusinessAgent(item('@agnes/attachments', { category: 'tools' }))).toBe(false)
  })

  it('lists installed plugins as one run: business agents, then enabled ones, then by name', () => {
    const row = (id: string, desired: string, category: string) =>
      ({
        id,
        desired,
        ...(category === 'business-agent' ? { agents: [{ ref: 'acme/kit#work', launch: {} }] } : {}),
      }) as unknown as Parameters<typeof orderInstalled>[0][number]
    const rows = [
      row('zeta', 'enabled', 'tools'),
      row('beta', 'disabled', 'developer'),
      row('alpha', 'enabled', 'integrations'),
      row('report', 'disabled', 'business-agent'),
      row('audit', 'enabled', 'business-agent'),
    ]
    expect(orderInstalled(rows, (item) => item.id).map((item) => item.id)).toEqual([
      'audit',
      'report',
      'alpha',
      'zeta',
      'beta',
    ])
  })
})

it('groups marketplace releases and opens or installs the selected release', async () => {
  const item: PackageCatalogDescriptor = {
    id: '@example/panel',
    version: '1.0.0',
    source: { type: 'file', ref: 'file:./bundled-examples/showcase/arbitrary-industry' },
    integrity: 'sha256-' + 'a'.repeat(64),
    license: 'MIT',
    contributions: [],
    provides: ['tool'],
    metadata: { displayName: 'Panel', summary: 'A panel', description: 'A panel' },
    compatibility: 'supported',
    sourceId: 'local',
    retrievedAt: '2026-10-14T00:00:00Z',
  }
  let chosen: string | undefined
  const view = {
    state: {
      catalog: [
        {
          ...item,
          id: 'developer/teaching',
          source: { type: 'file', ref: 'file:./bundled-examples/fde/knowledge-qa' },
        },
        item,
        { ...item, version: '2.0.0' },
        { ...item, version: '2.0.0' },
        {
          ...item,
          id: 'acme/parent-example',
          metadata: {
            displayName: 'Hidden example',
            summary: 'Example',
            description: 'Example',
            exampleOf: 'acme/parent',
          },
        },
      ],
      installed: [],
      loading: false,
    },
    tab: 'discover',
    query: '',
    kind: '',
    category: '',
    t: (key: string) => key,
    queryRaw: '',
    purposeText: (key: string) => key,
    can: () => true,
    render: () => {},
    settingsText: (key: string) => key,
    canEffect: () => true,
    inspecting: () => false,
    inspectFailure: () => undefined,
    loadCatalog: async () => {},
    setQuery: () => {},
    setKind: () => {},
    setCategory: () => {},
    primaryAction: (row: PackageCatalogDescriptor) => ({
      disabled: false,
      run: () => {
        chosen = row.version
      },
    }),
    selectItem: (row: PackageCatalogDescriptor) => {
      chosen = row.version
    },
  } as unknown as PluginView
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    flushSync(() => root.render(createElement(MarketTab, { view, t: (key) => key })))
    expect(host.querySelectorAll('[data-testid="market-card"]')).toHaveLength(1)
    expect(host.textContent).not.toContain('Hidden example')
    expect(host.querySelector('[data-testid="market-card"] footer .agh-meta')?.textContent).toBe('Tools')
    const combo = host.querySelector(
      '[data-testid="market-card"] footer [data-testid="plugin-version-picker"] [role="combobox"]',
    )
    if (!combo) throw new Error('Missing version control in the marketplace card footer')
    expect(combo.closest('.plugins-page-version-control')).toBeTruthy()
    expect(host.querySelector('.plugins-page-version-suffix')).toBeTruthy()
    expect(combo.getAttribute('aria-expanded')).toBe('false')
    await act(async () => combo.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })))
    const list = document.getElementById(combo.getAttribute('aria-controls') ?? '')
    if (!list) throw new Error('Missing marketplace version list')
    expect(host.contains(list)).toBe(false)
    const choices = [...list.querySelectorAll<HTMLElement>('[role="option"]')]
    expect(choices.map((entry) => entry.textContent)).toEqual(['v1.0.0', 'v2.0.0'])
    expect(choices[0]?.getAttribute('aria-selected')).toBe('true')
    expect(choices.every((choice) => choice.classList.contains('plugins-page-version-option'))).toBe(true)
    expect(choices[0]?.querySelector('.plugins-page-version-check')).toBeTruthy()
    await act(async () => choices[1]?.click())
    expect(combo.getAttribute('aria-expanded')).toBe('false')
    expect(chosen).toBeUndefined()
    expect(host.querySelector('[data-testid="market-card"]')?.getAttribute('data-plugin-version')).toBe(
      '2.0.0',
    )
    await act(async () => host.querySelector<HTMLButtonElement>('.plugins-page-card-title')?.click())
    const overview = document.querySelector('[data-testid="market-details"]')
    expect(overview?.textContent).toContain('v2.0.0')
    expect(chosen).toBeUndefined()
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="market-manage"]')?.click())
    expect(chosen).toBe('2.0.0')
    chosen = undefined
    host.querySelector<HTMLButtonElement>('[data-testid="market-install"]')?.click()
    expect(chosen).toBe('2.0.0')
  } finally {
    flushSync(() => root.unmount())
  }
})

it.each(['commit', 'unmount', 'cancel-button'] as const)(
  'reviews complete Skill content and cleans up abandoned review (%s)',
  async (outcome) => {
    vi.useFakeTimers()
    const prepared = {
      state: 'prepared',
      proposalId: 'skill-install-fixture',
      name: 'fixture',
      digest: 'a'.repeat(64),
      files: ['SKILL.md', 'bin/main.mjs'],
      fileCount: 2,
      environment: [{ name: 'node', evidence: 'probed', state: 'satisfied' }],
    }
    let finishCancellation!: (value: SkillImportResult) => void
    const cancellation = new Promise<SkillImportResult>((resolve) => {
      finishCancellation = resolve
    })
    const skillImport = vi
      .fn()
      .mockResolvedValueOnce({ state: 'running', proposalId: 'skill-check-fixture', phase: 'acquiring' })
      .mockResolvedValueOnce(prepared)
      .mockImplementationOnce(() =>
        outcome === 'cancel-button' ? cancellation : Promise.resolve({ ...prepared, state: 'installed' }),
      )
    const view = { api: { skillImport } } as unknown as PluginView
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    const button = (text: string) =>
      [...host.querySelectorAll<HTMLButtonElement>('button')].find((entry) => entry.textContent === text)
    try {
      flushSync(() =>
        root.render(
          createElement(SkillInstallDialog, {
            view,
            initialSource: 'git:https://github.com/owner/repository.git',
            t: (key) => key,
            onClose: vi.fn(),
          }),
        ),
      )
      await act(async () => undefined)
      expect(skillImport).toHaveBeenLastCalledWith({
        action: 'check',
        source: { type: 'git', ref: 'git:https://github.com/owner/repository.git' },
        scope: 'user',
        enable: false,
      })
      expect(host.textContent).toContain('skill.import.phase.acquiring')
      await act(async () => vi.advanceTimersByTimeAsync(300))
      expect(host.textContent).toContain('skill.import.env.satisfied')
      expect(host.textContent).toContain('skill.import.unverified')
      if (outcome === 'cancel-button') await act(async () => button('skill.import.cancel')?.click())
      if (outcome !== 'commit') return
      await act(async () => button('skill.import.confirm')?.click())
      expect(skillImport).toHaveBeenLastCalledWith({
        action: 'commit',
        proposalId: prepared.proposalId,
        expectedDigest: prepared.digest,
      })
      expect(host.textContent).toContain('skill.import.state.installed')
      expect(button('skill.import.confirm')).toBeUndefined()
    } finally {
      flushSync(() => root.unmount())
      finishCancellation({ state: 'cancelled' })
      host.remove()
      vi.useRealTimers()
      if (outcome !== 'commit') {
        expect(skillImport).toHaveBeenLastCalledWith({ action: 'cancel', proposalId: prepared.proposalId })
        expect(skillImport.mock.calls.filter(([arg]) => arg.action === 'cancel')).toHaveLength(1)
      }
    }
  },
)

it.each(['skill', 'mcp'] as const)(
  'retries a failed %s import cancellation without refreshing',
  async (kind) => {
    const prepared = { kind, state: 'prepared', proposalId: 'cancel-retry-fixture', digest: 'a'.repeat(64) }
    const skillImport = vi
      .fn()
      .mockResolvedValueOnce(prepared)
      .mockRejectedValueOnce(new Error('network unavailable'))
      .mockResolvedValueOnce({ ...prepared, state: 'cancelled' })
    const refresh = vi.fn(() => new Promise<void>(() => {}))
    const invalidated = vi.fn()
    const onClose = vi.fn()
    const view = { api: { skillImport }, canEffect: () => false, refresh } as unknown as PluginView
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    const button = (text: string) =>
      [...host.querySelectorAll<HTMLButtonElement>('button')].find((entry) => entry.textContent === text)!
    window.addEventListener('agnes:plugins-invalidated', invalidated)
    try {
      await act(async () =>
        root.render(
          createElement(SkillInstallDialog, {
            view,
            initialSource: 'git:https://github.com/owner/repository.git',
            t: (key) => key,
            onClose,
          }),
        ),
      )
      await act(async () => button('skill.import.cancel').click())
      expect(host.textContent).toContain('skill.import.failed')
      expect(onClose).not.toHaveBeenCalled()
      expect(button('skill.import.cancel').disabled).toBe(false)
      if (kind === 'skill') expect(button('skill.import.confirm').disabled).toBe(false)
      await act(async () => button('skill.import.cancel').click())
      expect(skillImport.mock.calls.slice(1)).toEqual([
        [{ action: 'cancel', proposalId: prepared.proposalId }],
        [{ action: 'cancel', proposalId: prepared.proposalId }],
      ])
      expect(onClose).toHaveBeenCalledOnce()
      expect(refresh).not.toHaveBeenCalled()
      expect(invalidated).not.toHaveBeenCalled()
    } finally {
      window.removeEventListener('agnes:plugins-invalidated', invalidated)
      await act(async () => root.unmount())
    }
  },
)

it.each(['path', 'file', 'url'] as const)(
  'preserves the manual %s source when selecting a Skill',
  async (type) => {
    const source = { type, ref: `${type}:fixture/skills` }
    const skillImport = vi
      .fn()
      .mockResolvedValueOnce({ state: 'selection_required', candidates: ['first', 'second'] })
      .mockResolvedValue({
        state: 'prepared',
        proposalId: 'skill-install-manual',
        name: 'first',
        digest: 'a'.repeat(64),
      })
    const host = document.body.appendChild(document.createElement('div')),
      root = createRoot(host)
    try {
      flushSync(() =>
        root.render(
          createElement(SkillInstallDialog, {
            view: { api: { skillImport } } as unknown as PluginView,
            initialSource: source,
            t: (key) => key,
            onClose: vi.fn(),
          }),
        ),
      )
      await act(async () => undefined)
      expect(skillImport).toHaveBeenLastCalledWith({ action: 'check', source, scope: 'user', enable: false })
      await act(async () => host.querySelector<HTMLButtonElement>('.skill-candidate')?.click())
      expect(skillImport).toHaveBeenLastCalledWith(
        expect.objectContaining({ action: 'check', source, subdirectory: 'first', enable: false }),
      )
    } finally {
      flushSync(() => root.unmount())
      host.remove()
    }
  },
)

it('cancels a late check response when its installation window has already closed', async () => {
  let finish: (value: { state: 'running'; proposalId: string; phase: string }) => void = () => undefined
  const check = new Promise<{ state: 'running'; proposalId: string; phase: string }>((resolve) => {
    finish = resolve
  })
  const skillImport = vi.fn().mockReturnValueOnce(check).mockResolvedValue({ state: 'cancelled' })
  const view = { api: { skillImport } } as unknown as PluginView
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  flushSync(() =>
    root.render(
      createElement(SkillInstallDialog, {
        view,
        initialSource: 'git:https://github.com/owner/repository.git',
        t: (key) => key,
        onClose: vi.fn(),
      }),
    ),
  )
  flushSync(() => root.unmount())
  await act(async () => {
    finish({ state: 'running', proposalId: 'skill-check-late', phase: 'acquiring' })
  })
  expect(skillImport).toHaveBeenLastCalledWith({ action: 'cancel', proposalId: 'skill-check-late' })
  host.remove()
})

it.each([false, true])(
  'reviews MCP connections and gates rollback on remove permission (remove=%s)',
  async (canRemove) => {
    const refresh = vi.fn(async () => {})
    const onClose = vi.fn()
    const prepared = {
      state: 'prepared',
      kind: 'mcp',
      proposalId: 'mcp-import-fixture',
      digest: 'a'.repeat(64),
      mcp: {
        servers: [
          {
            serverId: 'sample',
            transport: 'stdio',
            sandboxProfile: 'strict',
            command: 'node',
            args: ['server.mjs'],
            state: 'planned',
            selected: false,
          },
        ],
        skills: [{ path: '.agents/skills/companion', name: 'companion', state: 'prepared', fileCount: 2 }],
        requiredCredentials: [],
        configurationFiles: ['.mcp.json'],
        issues: [],
      },
    }
    const skillImport = vi
      .fn()
      .mockResolvedValueOnce(prepared)
      .mockResolvedValueOnce({ ...prepared, state: 'cancelled' })
      .mockResolvedValueOnce({
        ...prepared,
        mcp: {
          ...prepared.mcp,
          servers: prepared.mcp.servers.map((server) => ({ ...server, selected: true })),
        },
      })
      .mockResolvedValueOnce({ ...prepared, state: 'installed' })
      .mockResolvedValueOnce({ ...prepared, state: 'cancelled', phase: 'rolled-back' })
    const view = {
      api: { skillImport },
      canEffect: (permission: string) => permission !== 'packages.remove' || canRemove,
      refresh,
    } as unknown as PluginView
    const host = document.body.appendChild(document.createElement('div')),
      root = createRoot(host)
    try {
      flushSync(() =>
        root.render(
          createElement(SkillInstallDialog, {
            view,
            initialSource: 'git:https://github.com/example/mcp.git',
            t: (key) => key,
            onClose,
          }),
        ),
      )
      await act(async () => undefined)
      expect(host.textContent).toContain('mcp.import.connections')
      const choices = host.querySelectorAll<HTMLInputElement>('input[type=checkbox]')
      expect(choices).toHaveLength(2)
      expect(choices[0]?.checked).toBe(false)
      expect(choices[1]?.checked).toBe(true)
      await act(async () => {
        choices[0]?.click()
      })
      const apply = [...host.querySelectorAll<HTMLButtonElement>('button')].find(
        (button) => button.textContent === 'mcp.import.configure',
      )
      await act(async () => apply?.click())
      expect(skillImport).toHaveBeenLastCalledWith(
        expect.objectContaining({ action: 'check', mcpServers: ['sample'] }),
      )
      const reviewedChoices = host.querySelectorAll<HTMLInputElement>('input[type=checkbox]')
      expect(reviewedChoices).toHaveLength(3)
      expect(reviewedChoices[0]?.checked).toBe(true)
      expect(reviewedChoices[1]?.checked).toBe(true)
      await act(async () => reviewedChoices[2]?.click())
      const confirm = [...host.querySelectorAll<HTMLButtonElement>('button')].find(
        (button) => button.textContent === 'skill.import.confirm',
      )
      await act(async () => confirm?.click())
      expect(skillImport).toHaveBeenLastCalledWith({
        action: 'commit',
        proposalId: prepared.proposalId,
        expectedDigest: prepared.digest,
        skillDirectories: ['.agents/skills/companion'],
        mcpServers: ['sample'],
        testConnection: true,
      })
      expect(host.textContent).toContain('mcp.import.state.installed')
      const rollback = [...host.querySelectorAll<HTMLButtonElement>('button')].find(
        (button) => button.textContent === 'mcp.import.rollback',
      )
      if (!rollback) throw new Error('Missing rollback action')
      expect(rollback.disabled).toBe(!canRemove)
      if (canRemove) {
        await act(async () => rollback.click())
        const confirmRollback = [...host.querySelectorAll<HTMLButtonElement>('button')].find(
          (button) => button.textContent === 'mcp.import.confirmRollback',
        )
        await act(async () => confirmRollback?.click())
        expect(skillImport).toHaveBeenLastCalledWith({
          action: 'rollback',
          proposalId: prepared.proposalId,
          expectedDigest: prepared.digest,
        })
      }
      const close = [...host.querySelectorAll<HTMLButtonElement>('button')].find(
        (button) => button.textContent === 'skill.import.close',
      )
      await act(async () => close?.click())
      expect(refresh).toHaveBeenCalledOnce()
      expect(onClose).toHaveBeenCalledOnce()
    } finally {
      flushSync(() => root.unmount())
      host.remove()
    }
  },
)

it('merges indexed plugins into one gallery and reviews pinned versions without remote requests', async () => {
  const community: NonNullable<PackageCatalogPage['communityIndex']> = {
    state: 'ready',
    error: null,
    totalReported: 25,
    lastSuccessAt: new Date().toISOString(),
    nextAttemptAt: null,
    items: Array.from({ length: 25 }, (_, id) => ({
      id: `author/repo-${id}`,
      name: `author/repo-${id}`,
      fullName: `author/repo-${id}`,
      description: id === 5 ? '极光' : '<script>not markup</script>',
      author: 'Example Author',
      versions: [
        {
          version: '1.0.0',
          source: { type: 'git', ref: `git:https://github.com/author/repo-${id}.git#${'a'.repeat(40)}` },
          ...(id === 0
            ? {
                provides: ['tool', 'mcp'],
                publishTimestamp: 1_700_000_000,
                compatibility: { kind: 'declared-compatible', range: '>=1.2.0' },
              }
            : { compatibility: { kind: 'undeclared' } }),
        },
        {
          version: '2.0.0',
          source: { type: 'git', ref: `git:https://github.com/author/repo-${id}.git#${'b'.repeat(40)}` },
          provides: ['loop'],
          publishTimestamp: 1_710_000_000,
          compatibility: { kind: 'incompatible', range: '^9.0.0' },
        },
      ],
    })),
  }
  const fetcher = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('No external fetch expected'))
  const visibleFrames = vi.spyOn(webUI, 'canUseVisibleAnimationFrame')
  const catalog = vi.fn(async () => ({ items: [], nextCursor: null, community }))
  const inspect = vi.fn()
  let installAllowed = true
  const loadCatalog = vi.fn(async (): Promise<void> => {
    view.state.loading = true
  })
  const view = {
    state: {
      community,
      communityVersion: 3,
      catalog: [
        {
          id: '@example/official',
          version: '1.0.0',
          source: { type: 'file', ref: 'file:./official' },
          sourceId: 'builtin-plugins',
          integrity: `sha256-${'a'.repeat(64)}`,
          license: 'MIT',
          contributions: [],
          compatibility: 'supported',
          retrievedAt: new Date().toISOString(),
        },
      ],
      installed: [],
      loading: false,
    },
    api: { catalog },
    refreshCommunity: catalog,
    tab: 'discover',
    query: '',
    queryRaw: '',
    kind: '',
    t: (key: string) => key,
    purposeText: (key: string) => key,
    render: () => renderMarket(),
    can: () => true,
    canEffect: () => installAllowed,
    inspecting: () => false,
    inspectFailure: () => undefined,
    primaryAction: () => ({ disabled: false, run: () => undefined }),
    loadCatalog,
    inspect,
  } as unknown as PluginView
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const renderMarket = () => root.render(createElement(MarketTab, { view, t: (key) => key }))
  const communityCards = () => host.querySelectorAll('[data-testid="community-card"]')
  let notifyTail: ((isIntersecting: boolean) => void) | undefined
  const tailReady = () => vi.waitFor(() => expect(notifyTail).toBeDefined())
  const notify = async (visible: boolean) => {
    await tailReady()
    await act(async () => notifyTail?.(visible))
  }
  const fill = async (count: number) => {
    while (communityCards().length < count) {
      const before = communityCards().length
      await notify(true)
      expect(communityCards().length).toBeGreaterThan(before)
    }
    expect(communityCards()).toHaveLength(count)
  }
  try {
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(private readonly callback: IntersectionObserverCallback) {}
        observe(target: Element) {
          if (!target.matches('.plugins-page-gallery-tail')) return
          notifyTail = (isIntersecting) =>
            this.callback(
              [{ target, isIntersecting } as IntersectionObserverEntry],
              this as unknown as IntersectionObserver,
            )
        }
        disconnect() {
          notifyTail = undefined
        }
      },
    )
    flushSync(renderMarket)
    expect(host.querySelectorAll('[data-testid="market-list"]')).toHaveLength(1)
    expect(host.querySelectorAll('[data-testid="market-card"]')).toHaveLength(1)
    const nativeCard = host.querySelector('[data-testid="market-card"]')!
    expect(nativeCard.querySelector('footer .plugins-page-card-version')?.textContent).toContain(
      nativeCard.getAttribute('data-plugin-version'),
    )
    const firstBatch = 6
    expect(communityCards()).toHaveLength(firstBatch - 1)
    expect(host.querySelector('.plugin-more')).toBeNull()
    await notify(false)
    expect(communityCards()).toHaveLength(firstBatch - 1)
    expect(loadCatalog).not.toHaveBeenCalled()
    await notify(true)
    expect(communityCards().length).toBeGreaterThan(firstBatch - 1)
    expect(communityCards().length).toBeLessThan(23)
    await fill(23)
    expect(loadCatalog).not.toHaveBeenCalled()
    expect(host.querySelectorAll('.community-market-topics a')).toHaveLength(0)
    expect(host.textContent).not.toContain('community.coverage')
    expect(host.textContent).not.toContain('community.updated')
    await choosePluginOption(host.querySelector('.plugin-source-filter'), 'source.community')
    expect(communityCards()).toHaveLength(firstBatch)
    expect(host.querySelectorAll('[data-testid="market-card"]')).toHaveLength(0)
    expect(host.querySelector('.community-market-card p')?.textContent).toBe('<script>not markup</script>')
    expect(host.querySelector('script')).toBeNull()
    const views = host.querySelectorAll<HTMLButtonElement>('[data-testid="community-view"]')
    await act(async () => views[0]?.click())
    const details = () => document.querySelector('[data-testid="community-details"]')
    await vi.waitFor(() => expect(details()).not.toBeNull())
    expect(details()?.querySelectorAll('.community-market-topics a')).toHaveLength(0)
    expect(host.textContent).toContain('Example Author')
    expect(host.textContent).toContain('1.0.0')
    expect(host.textContent).not.toContain('Stars')
    expect(details()?.textContent).toContain('<script>not markup</script>')
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('market.inspectHint')
    expect(details()?.textContent).toContain('community.compatibility.declared-compatible')
    expect(details()?.textContent).toContain('kind.tool · kind.mcp')
    expect(details()?.querySelector('time')?.dateTime).toBe('2023-11-14T22:13:20.000Z')
    const firstPin = 'a'.repeat(40)
    expect(
      details()?.querySelector(`a[href="https://github.com/author/repo-0/commit/${firstPin}"]`)?.textContent,
    ).toBe(firstPin)
    await act(async () =>
      document.querySelector<HTMLButtonElement>('[aria-label="community.close"]')?.click(),
    )
    await vi.waitFor(() => expect(details()).toBeNull())
    await vi.waitFor(() => expect(document.activeElement).toBe(views[0]))
    await act(async () => views[1]?.click())
    const pinInDetails = details()?.querySelector<HTMLButtonElement>('[data-market-pin]')
    if (!pinInDetails) throw new Error('Missing pin in community details')
    await act(async () => pinInDetails.click())
    expect(pinInDetails.getAttribute('aria-pressed')).toBe('true')
    expect(host.querySelectorAll('[data-testid="market-pinned"] article')).toHaveLength(1)
    await act(async () => pinInDetails.click())
    expect(host.querySelector('[data-testid="market-pinned"]')).toBeNull()
    expect(details()?.textContent).toContain('community.compatibility.undeclared')
    expect(details()?.textContent).toContain('community.notRecorded')
    expect(details()?.querySelector('time')).toBeNull()
    await choosePluginOption(details()?.querySelector('[data-testid="community-version-picker"]'), 'v2.0.0')
    expect(details()?.textContent).toContain('community.compatibility.incompatible')
    expect(details()?.textContent).toContain('^9.0.0')
    expect(details()?.textContent).toContain('kind.loop')
    expect(details()?.textContent).not.toContain('community.typeUnknown')
    expect(details()?.querySelector('time')?.dateTime).toBe('2024-03-09T16:00:00.000Z')
    const secondPin = 'b'.repeat(40)
    expect(details()?.querySelector(`a[href$="/commit/${secondPin}"]`)?.textContent).toBe(secondPin)
    expect(
      document.querySelector('[role="dialog"] a[href="https://github.com/author/repo-1/releases"]'),
    ).not.toBeNull()

    installAllowed = false
    flushSync(renderMarket)
    const checkAction = () =>
      [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((button) =>
        button.matches('[data-testid="community-inspect"]'),
      )
    expect(checkAction()?.disabled).toBe(true)
    await act(async () => checkAction()?.click())
    expect(inspect).not.toHaveBeenCalled()
    installAllowed = true
    view.state.community = {
      ...community,
      items: community.items.map((row) => ({
        ...row,
        ...(row.versions
          ? { versions: row.versions.map(({ version, source }) => ({ version, source })) }
          : {}),
      })),
    }
    view.state.communityVersion = 2
    flushSync(renderMarket)
    expect(details()?.textContent).toContain('community.unverified')
    expect(details()?.textContent).not.toContain('^9.0.0')
    expect(details()?.querySelector('time')).toBeNull()
    expect(details()?.querySelector(`a[href$="/commit/${secondPin}"]`)?.textContent).toBe(secondPin)
    const check = checkAction()
    await act(async () => check?.click())
    expect(inspect).toHaveBeenCalledWith(
      { type: 'git', ref: `git:https://github.com/author/repo-1.git#${'b'.repeat(40)}` },
      'install',
      check,
      undefined,
      'community:author/repo-1',
    )
    await act(async () =>
      document.querySelector<HTMLButtonElement>('[aria-label="community.close"]')?.click(),
    )
    await vi.waitFor(() => expect(details()).toBeNull())
    view.state.community = community
    view.state.communityVersion = 3
    flushSync(renderMarket)
    await notify(true)
    const rendered = communityCards().length
    expect(rendered).toBeGreaterThan(firstBatch)
    expect(rendered).toBeLessThan(25)
    await notify(false)
    expect(communityCards()).toHaveLength(rendered)
    await fill(25)
    expect(notifyTail).toBeUndefined()
    expect(loadCatalog).not.toHaveBeenCalled()

    view.state.nextCursor = 'page-2'
    flushSync(renderMarket)
    await notify(false)
    expect(loadCatalog).not.toHaveBeenCalled()
    await tailReady()
    const notifyPage = notifyTail!
    await act(async () => {
      notifyPage(true)
      notifyPage(true)
    })
    expect(loadCatalog).toHaveBeenCalledTimes(1)
    expect(loadCatalog).toHaveBeenLastCalledWith('page-2')
    expect(notifyTail).toBeUndefined()
    view.state.loading = false
    view.state.nextCursor = 'page-3'
    flushSync(renderMarket)
    await notify(true)
    expect(loadCatalog).toHaveBeenCalledTimes(2)
    expect(loadCatalog).toHaveBeenLastCalledWith('page-3')
    view.state.loading = false
    view.state.error = { code: 'CATALOG_ERROR', message: 'Catalog unavailable' }
    flushSync(renderMarket)
    expect(notifyTail).toBeUndefined()

    view.kind = 'tool'
    flushSync(renderMarket)
    expect(communityCards()).toHaveLength(1)
    expect(communityCards()[0]?.textContent).toContain('author/repo-0')
    view.kind = 'mcp'
    flushSync(renderMarket)
    expect(communityCards()).toHaveLength(1)
    expect(communityCards()[0]?.textContent).toContain('author/repo-0')
    view.kind = 'loop'
    flushSync(renderMarket)
    expect(communityCards()).toHaveLength(0)
    await choosePluginOption(host.querySelector('[data-testid="plugin-filter"]'), 'community.typeUnknown')
    expect(communityCards()).toHaveLength(firstBatch)
    expect(communityCards()[0]?.textContent).toContain('author/repo-1')
    view.query = 'repo-0'
    flushSync(renderMarket)
    expect(communityCards()).toHaveLength(0)
    view.query = ''
    await choosePluginOption(host.querySelector('[data-testid="plugin-filter"]'), 'market.type.all')
    flushSync(renderMarket)
    expect(communityCards()).toHaveLength(firstBatch)
    await notify(true)
    view.query = 'author/repo-'
    flushSync(renderMarket)
    expect(communityCards()).toHaveLength(firstBatch)
    view.query = 'repo-5'
    flushSync(renderMarket)
    expect(communityCards()).toHaveLength(1)
    expect(host.textContent).toContain('author/repo-5')
    view.query = 'no-match'
    view.state.community = { ...community, state: 'syncing' }
    flushSync(renderMarket)
    expect(host.textContent).toContain('market.none')
    expect(host.textContent).not.toContain('market.loading')
    view.state.community = { ...community, items: [], state: 'syncing' }
    flushSync(renderMarket)
    expect(host.textContent).toContain('market.none')
    view.state.community = { ...community, items: [], state: 'pending', lastSuccessAt: null }
    flushSync(renderMarket)
    expect(host.textContent).toContain('market.loading')
    expect(fetcher).not.toHaveBeenCalled()
    expect(catalog).not.toHaveBeenCalled()
    await act(async () => window.dispatchEvent(new Event('focus')))
    expect(catalog).toHaveBeenCalled()
    expect(fetcher).not.toHaveBeenCalled()

    view.state.community = community
    view.kind = 'mcp'
    view.query = ''
    flushSync(renderMarket)

    const frames = new Map<number, FrameRequestCallback>()
    let nextFrameId = 0
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      const id = ++nextFrameId
      frames.set(id, callback)
      return id
    })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      frames.delete(id)
    })
    const runFrame = (timestamp: number) => {
      for (const [id, callback] of [...frames]) {
        if (frames.delete(id)) callback(timestamp)
      }
    }
    visibleFrames.mockReturnValue(true)
    view.kind = ''
    flushSync(renderMarket)
    expect(host.querySelector('[data-testid="market-list"]')).not.toBeNull()
    expect(communityCards()).toHaveLength(0)

    await act(async () => {
      // Keep the old filter's frame update pending when the search commits.
      runFrame(16)
      view.queryRaw = '极光'
      view.query = '极光'
      flushSync(renderMarket)
      runFrame(32)
    })
    expect(communityCards()).toHaveLength(1)
    expect(communityCards()[0]?.textContent).toContain('author/repo-5')
    expect(communityCards()[0]?.textContent).toContain('极光')
  } finally {
    flushSync(() => root.unmount())
    visibleFrames.mockRestore()
    fetcher.mockRestore()
    vi.unstubAllGlobals()
  }
})

describe('skill detail', () => {
  const skill = {
    kind: 'skill',
    resourceId: 'skill:weekly',
    name: 'weekly-report',
    description: 'Writes the weekly report.',
    priority: 100,
    revision: 'skill-row:v1:abc',
    stale: false,
    sourceIdentity: { scope: 'workspace', rootKey: 'workspace-agnes', sourceId: 's1' },
    resolution: { winner: true, shadowed: [] },
  } as unknown as Parameters<typeof SkillDetailContent>[0]['skill']
  function render() {
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    flushSync(() =>
      root.render(
        createElement(SkillDetailContent, {
          skill,
          disabled: false,
          actions: [],
          onAction: () => {},
          onPrioritySave: () => {},
          onClose: () => {},
        }),
      ),
    )
    return host
  }
  // Advanced settings are on unless the reader turned them off.
  beforeEach(() => setAdvancedSettingsShown(false))
  afterEach(() => setAdvancedSettingsShown(false))

  it('shows what the skill is and where it comes from, without priority or identifiers', () => {
    const host = render()
    expect(host.textContent).toContain('Workspace skills folder')
    expect(host.querySelector('[data-testid="skill-advanced"]')).toBeNull()
    expect(host.textContent).not.toContain('skill-row:v1:abc')
  })

  it('adds name priority and technical details once advanced settings are shown', () => {
    setAdvancedSettingsShown(true)
    const host = render()
    expect(host.querySelector('[data-testid="skill-advanced"]')).not.toBeNull()
    expect(host.textContent).toContain('Priority 100')
    expect(host.textContent).toContain('skill-row:v1:abc')
  })
})

it('offers only missing Mac grants and manages approved permissions without another request', async () => {
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const view = {
    state: { inventoryAuthoritative: true },
    can: () => true,
    canEffect: () => true,
  } as unknown as PluginView
  const permissions = { accessibility: true, screenRecording: false }
  let finishGuide!: () => void
  const guide = new Promise<void>((resolve) => {
    finishGuide = resolve
  })
  const settings = vi.fn(async (action: string, value?: string) => {
    if (action === 'permissions' && value === 'screenRecording') {
      await guide
      permissions.screenRecording = true
    }
    return {
      enabled: true,
      installed: true,
      requested: true,
      helper: true,
      available: true,
      connection: 'verified',
      helperGeneration: 'a'.repeat(64),
      ready: permissions.accessibility && permissions.screenRecording,
      permissions: { ...permissions },
      mode: 'app',
      grants: [],
    }
  })
  Object.defineProperty(window, 'aghComputerUse', { configurable: true, value: { settings } })
  try {
    await act(async () =>
      root.render(
        createElement(
          PushStack,
          { rootTitle: 'Plugins' },
          createElement(ComputerRow, { view }),
          createElement(ComputerPage, { view }),
        ),
      ),
    )
    await act(async () => host.querySelector<HTMLButtonElement>('.plugin-details-button')!.click())
    const panel = host.querySelector('[data-testid=computer-control-settings]')!
    const grants = () => panel.querySelectorAll('[data-tone=ok]')
    const request = () =>
      Array.from(panel.querySelectorAll('button')).filter((b) =>
        /申请权限|Request access/.test(b.textContent ?? ''),
      )
    const help = () =>
      Array.from(panel.querySelectorAll('button')).find((b) =>
        /系统设置中已开启|Already enabled in System Settings/.test(b.textContent ?? ''),
      )
    expect(help()).toBeDefined()
    expect(grants()).toHaveLength(1)
    expect(request()).toHaveLength(1)
    await act(async () => request()[0]!.click())
    expect(settings).toHaveBeenCalledWith('permissions', 'screenRecording')
    expect(panel.textContent).toMatch(/等待授权|Waiting for access/)
    expect(panel.querySelector('[data-tone="loading"]')).toBeNull()
    await act(async () => finishGuide())
    expect(request()).toHaveLength(0)
    expect(grants()).toHaveLength(2)
    expect(help()).toBeUndefined()
    await act(async () =>
      panel
        .querySelector<HTMLButtonElement>('button[aria-label^="Manage"],button[aria-label^="管理"]')!
        .click(),
    )
    expect(settings).toHaveBeenCalledWith('settings', 'accessibility')
    permissions.accessibility = false
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
    })
    expect(request()).toHaveLength(1)
    expect(grants()).toHaveLength(1)
    const recovery = help()
    if (!recovery) throw Error('Missing permission recovery after revocation')
    await act(async () => recovery.click())
    expect(recovery.getAttribute('aria-expanded')).toBe('true')
    expect(panel.textContent).toContain(
      `~/Library/Application Support/Agnes Harness/Computer Use/${'a'.repeat(64)}/AGH Computer Use.app`,
    )
    const recheck = Array.from(panel.querySelectorAll('button')).find((b) =>
      /重新检测权限|Recheck permissions/.test(b.textContent ?? ''),
    )
    permissions.accessibility = true
    if (!recheck) throw Error('Missing permission recheck')
    await act(async () => recheck.click())
    expect(request()).toHaveLength(0)
    expect(grants()).toHaveLength(2)
    expect(help()).toBeUndefined()
    expect(settings).not.toHaveBeenCalledWith('permissions', 'accessibility')
  } finally {
    await act(async () => root.unmount())
    Reflect.deleteProperty(window, 'aghComputerUse')
  }
})

it('keeps all plugins in a single list with the bundled helper enable toggle', async () => {
  const row = (id: string, category: string, exampleOf?: string) => ({
    id,
    version: '1.0.0',
    ...(category === 'business-agent' ? { agents: [{ ref: 'acme/kit#work', launch: {} }] } : {}),
    source: {
      type: 'file',
      ref: `file:./${id === '@agnes/plugin-helper' ? 'bundled-plugins/plugin-helper' : 'examples/plugin'}`,
    },
    presentation: { origin: id === '@agnes/plugin-helper' ? 'official' : 'example', rows: [] },
    trusted: true,
    desired: 'enabled',
    actual: 'running',
    blockers: [],
    contributions: [],
    metadata: {
      displayName: id,
      summary: id,
      description: id,
      ...(exampleOf ? { exampleOf } : {}),
    },
  })
  const rows = [
    row('@agnes/plugin-helper', 'developer'),
    row('acme/example', 'example', '@agnes/plugin-helper'),
    row('@agnes-fde/support-triage', 'business-agent'),
  ]
  const toggle = vi.fn(async () => {})
  const view = {
    state: {
      installed: rows,
      loading: false,
      inventoryAuthoritative: true,
      operations: new Map(),
      externalPackages: [
        {
          id: 'mcp-import-00000000-0000-4000-8000-000000000000',
          name: 'sample/mcp-kit',
          source: { type: 'git', ref: 'git:https://github.com/sample/mcp-kit.git#fixed' },
          result: { kind: 'mcp', state: 'installed' },
          resources: [
            { kind: 'mcp', resourceId: 'mcp/sample', name: 'sample', state: 'present' },
            { kind: 'skill', resourceId: 'skill/user/companion', name: 'companion', state: 'present' },
          ],
        },
      ],
    },
    filteredInstalled: () => rows,
    locale: { getSnapshot: () => 'en' },
    query: '',
    queryRaw: '',
    kind: '',
    category: '',
    t: (key: string) => key,
    purposeText: (key: string) => key,
    settingsText: (key: string) => key,
    can: () => true,
    canEffect: () => true,
    detailActions: () => [],
    surfaceLinks: () => [],
    packageBusy: () => false,
    runtimeState: () => undefined,
    presentationOf: () => undefined,
    primaryAction: () => ({ label: 'Review', disabled: false, run: async () => {} }),
    confirmDisable: toggle,
    render: () => {},
  } as unknown as PluginView
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    flushSync(() => root.render(createElement(PluginsTab, { view, t: (key) => key, summaries: {} })))
    expect(host.querySelector('[data-testid="computer-control-row"]')).toBeNull()
    const builtin = host.querySelector('[data-testid="plugin-browser"]')!
    expect(host.querySelector('[data-testid="plugin-builtin"]')).toBeNull()
    expect(builtin.textContent).toContain('@agnes/plugin-helper')
    expect(host.querySelector('[data-testid="plugin-browser"]')?.textContent).toContain(
      '@agnes-fde/support-triage',
    )
    expect(host.querySelector('[data-plugin-id="acme/example"]')).not.toBeNull()
    expect(builtin.querySelector('[data-testid="external-plugin-row"]')?.textContent).toContain(
      'sample/mcp-kit',
    )
    expect(
      builtin
        .querySelector('[data-testid="external-plugin-row"] button[role="switch"]')
        ?.getAttribute('aria-checked'),
    ).toBe('false')
    expect(builtin.querySelector('[data-testid="external-plugin-row"] .plugin-row-actions')).not.toBeNull()
    expect(host.querySelector('[data-testid="plugin-capability-settings"]')).toBeNull()
    expect(host.querySelector('.plugins-capability-card')).toBeNull()
    expect(
      [...builtin.querySelectorAll('.agnes-settings-list > [data-testid="plugin-capability-row"]')].map(
        (entry) => entry.getAttribute('data-capability'),
      ),
    ).toEqual(['search', 'subagents'])
    const sourceFilter = host.querySelector('.plugin-source-filter')
    await choosePluginOption(sourceFilter, 'source.official')
    expect(
      [...host.querySelectorAll('[data-plugin-id]')].map((row) => row.getAttribute('data-plugin-id')),
    ).toEqual(['@agnes/plugin-helper'])
    expect(host.querySelectorAll('[data-testid="plugin-capability-row"]')).toHaveLength(2)
    await choosePluginOption(sourceFilter, 'source.local')
    expect(host.querySelectorAll('[data-plugin-id]')).toHaveLength(2)
    expect(host.querySelectorAll('[data-testid="plugin-capability-row"]')).toHaveLength(0)
    await choosePluginOption(sourceFilter, 'source.community')
    expect(host.querySelectorAll('[data-testid="plugin-capability-row"]')).toHaveLength(0)
    await choosePluginOption(sourceFilter, 'source.all')
    expect(host.querySelectorAll('[data-testid="plugin-capability-row"]')).toHaveLength(2)

    const enable = builtin.querySelector<HTMLButtonElement>(
      '[data-plugin-id="@agnes/plugin-helper"] button[role="switch"]',
    )!
    expect(enable).not.toBeNull()
    expect(enable.disabled).toBe(false)
    enable.click()
    expect(toggle).toHaveBeenCalledWith(expect.objectContaining({ id: '@agnes/plugin-helper' }))
    Object.defineProperty(window, 'aghComputerUse', {
      configurable: true,
      value: { settings: async () => ({ mode: 'app', enabled: false, installed: true, grants: [] }) },
    })
    try {
      rows.push(row('@agnes/computer-use', 'developer'))
      view.query = 'computer use'
      flushSync(() => root.render(createElement(PluginsTab, { view, t: (key) => key, summaries: {} })))
      expect(host.querySelectorAll('[data-plugin-id="@agnes/computer-use"]')).toHaveLength(1)
      expect(
        host
          .querySelector('[data-testid="computer-control-row"] [role="switch"]')
          ?.getAttribute('aria-checked'),
      ).toBe('false')
      const computer = host.querySelector('[data-testid=computer-control-row]')!
      expect(computer.querySelector('[aria-haspopup="menu"]')).not.toBeNull()
      expect(computer.textContent).not.toMatch(/官方|Official/)
      expect(pluginPageTab(pluginPage('computer-control')!)).toBe('plugins')
      rows.pop()
    } finally {
      Reflect.deleteProperty(window, 'aghComputerUse')
    }
    view.query = 'companion'
    flushSync(() => root.render(createElement(PluginsTab, { view, t: (key) => key, summaries: {} })))
    expect(host.querySelector('[data-testid="external-plugin-row"]')).not.toBeNull()
    view.query = 'no-such-plugin'
    flushSync(() => root.render(createElement(PluginsTab, { view, t: (key) => key, summaries: {} })))
    expect(host.querySelector('[data-testid="external-plugin-row"]')).toBeNull()
    expect(host.querySelectorAll('[data-testid="plugin-capability-row"]')).toHaveLength(0)
  } finally {
    flushSync(() => root.unmount())
  }
})

it.each(['zh-CN', 'en'] as const)(
  'filters unified built-in capabilities without false empty states, preserves focus across refresh, links status via aria-describedby, and summarizes ready-with-history rows once (%s)',
  (locale) => {
    const heldRow = (id: string, reasonCode: 'ready-with-history' | 'ready') => ({
      id,
      version: '1.0.0',
      source: { type: 'file', ref: `file:./bundled-plugins/${id.split('/')[1]}` },
      presentation: { origin: 'official', rows: [] },
      trusted: true,
      desired: 'enabled',
      actual: 'running',
      blockers: [],
      contributions: [],
      primaryStatus: {
        state: 'ready',
        reasonCode,
        nextAction: 'none',
        reason: { en: 'Backend reason', 'zh-CN': '后端原因' },
      },
      metadata: { displayName: id, summary: `${id} summary`, description: id },
    })
    const installed = [
      heldRow('@agnes/alpha', 'ready-with-history'),
      heldRow('@agnes/beta', 'ready-with-history'),
    ]
    const view = {
      state: {
        installed,
        loading: false,
        inventoryAuthoritative: true,
        operations: new Map(),
        externalPackages: [],
      },
      filteredInstalled: () => {
        const needle = view.query.trim().toLowerCase()
        return needle ? installed.filter((item) => item.id.toLowerCase().includes(needle)) : installed
      },
      locale: { getSnapshot: () => locale },
      query: '',
      queryRaw: '',
      kind: '',
      category: '',
      t: (key: string) => key,
      purposeText: (key: string) => key,
      settingsText: (key: string) => key,
      can: () => true,
      canEffect: () => true,
      detailActions: () => [],
      surfaceLinks: () => [],
      packageBusy: () => false,
      runtimeState: () => undefined,
      presentationOf: () => undefined,
      primaryAction: () => ({ label: 'Review', disabled: false, run: async () => {} }),
      confirmDisable: vi.fn(),
      confirmEnable: vi.fn(),
      render: () => {},
    } as unknown as PluginView
    const t = (key: string) => pluginsPageCatalog[locale]?.[key] ?? key
    const expectedName = t('cap.search.name')
    const attentionText = locale === 'zh-CN' ? '待开启权限' : 'Setup needed'
    const okText = locale === 'zh-CN' ? '可用' : 'Available'
    let summaries: Partial<Record<'search' | 'subagents', { text: string; attention?: boolean }>> = {
      search: { text: attentionText, attention: true },
      subagents: { text: t('summary.subagents.builtin') },
    }
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    const render = () =>
      flushSync(() =>
        root.render(
          createElement(
            PushStack,
            { rootTitle: t('back') },
            createElement(PluginsTab, { view, t, summaries }),
          ),
        ),
      )
    try {
      render()
      const rows = host.querySelectorAll('.agnes-settings-list > [data-testid="plugin-capability-row"]')
      expect(rows).toHaveLength(2)
      const searchButton = host.querySelector<HTMLButtonElement>(
        '[data-capability="search"] .plugin-details-button',
      )
      const searchStatus = host.querySelector<HTMLElement>(
        '[data-capability="search"] [data-testid="plugin-capability-status"]',
      )
      expect(searchButton?.tagName).toBe('BUTTON')
      expect(searchButton?.textContent).toBe(expectedName)
      expect(searchStatus?.textContent).toBe(attentionText)
      expect(searchStatus?.getAttribute('data-attention')).toBe('true')
      const describedBy = searchButton?.getAttribute('aria-describedby')
      expect(describedBy).toBeTruthy()
      expect(searchStatus?.id).toBe(describedBy)
      expect(host.querySelector(`#${CSS.escape(describedBy ?? '')}`)?.textContent).toBe(attentionText)

      // Accessible description tracks live status updates and clears cleanly when summary is absent.
      summaries = { ...summaries, search: { text: okText } }
      render()
      const updatedDescribedBy = searchButton?.getAttribute('aria-describedby')
      expect(updatedDescribedBy).toBe(describedBy)
      expect(host.querySelector(`#${CSS.escape(updatedDescribedBy ?? '')}`)?.textContent).toBe(okText)

      summaries = {
        subagents: { text: t('summary.subagents.builtin') },
      }
      render()
      expect(searchButton?.getAttribute('aria-describedby')).toBeNull()

      summaries = { ...summaries, search: { text: attentionText, attention: true } }
      render()
      const primaryStatuses = host.querySelectorAll('[data-testid="plugin-primary-status"]')
      expect(primaryStatuses).toHaveLength(2)
      for (const status of primaryStatuses) {
        expect(status.getAttribute('data-reason')).toBe('ready-with-history')
        expect(status.getAttribute('data-quiet')).toBe('true')
      }
      expect(host.querySelectorAll('[data-testid="plugins-held-history-summary"]')).toHaveLength(1)

      // Matching only Web search never shows empty state and keeps the focused button mounted across loading refresh.
      view.query = 'Web search'
      render()
      expect(host.querySelectorAll('[data-testid="plugin-capability-row"]')).toHaveLength(1)
      expect(host.querySelector('[data-capability="search"]')).not.toBeNull()
      expect(host.querySelector('.plugin-empty')).toBeNull()
      expect(host.querySelector('[data-testid="plugins-held-history-summary"]')).toBeNull()

      const focusedButton = host.querySelector<HTMLButtonElement>(
        '[data-capability="search"] .plugin-details-button',
      )
      expect(focusedButton).not.toBeNull()
      focusedButton?.focus()
      expect(document.activeElement).toBe(focusedButton)

      view.state.loading = true
      render()
      expect(host.querySelector('[data-capability="search"] .plugin-details-button')).toBe(focusedButton)
      expect(document.activeElement).toBe(focusedButton)
      expect(
        host.querySelector('.agnes-settings-state[data-tone="loading"][aria-busy="true"]'),
      ).not.toBeNull()

      view.state.loading = false
      render()
      expect(host.querySelector('[data-capability="search"] .plugin-details-button')).toBe(focusedButton)
      expect(document.activeElement).toBe(focusedButton)
      expect(host.querySelector('.agnes-settings-state[data-tone="loading"]')).toBeNull()

      // Search by live summary text also matches the capability row without empty state.
      view.query = attentionText
      render()
      expect(host.querySelectorAll('[data-testid="plugin-capability-row"]')).toHaveLength(1)
      expect(host.querySelector('[data-capability="search"]')).not.toBeNull()
      expect(host.querySelector('.plugin-empty')).toBeNull()

      // Unrelated kind filter hides capabilities; tool kind keeps them.
      view.query = ''
      view.kind = 'mcp'
      render()
      expect(host.querySelectorAll('[data-testid="plugin-capability-row"]')).toHaveLength(0)
      expect(host.querySelector('.plugin-empty')).not.toBeNull()

      view.kind = 'tool'
      render()
      expect(host.querySelectorAll('[data-testid="plugin-capability-row"]')).toHaveLength(2)
      expect(host.querySelector('.plugin-empty')).toBeNull()

      // Activating the native capability title button opens its pushed detail page.
      view.kind = ''
      view.query = 'Web search'
      render()
      const activeButton = host.querySelector<HTMLButtonElement>(
        '[data-capability="search"] .plugin-details-button',
      )
      expect(activeButton?.type).toBe('button')
      expect(activeButton?.disabled).toBe(false)
      expect(activeButton?.textContent).toBe(expectedName)
      flushSync(() => activeButton?.click())
      expect(host.querySelector('.agh-push-stack')?.getAttribute('data-push-page')).toBe('search')
    } finally {
      flushSync(() => root.unmount())
    }
  },
)

it('filters a single inventory by provenance source and declared capabilities independently of registered evidence', async () => {
  const { matchesPluginFilters, pluginSource } = await import('../src/pages/plugins/plugins-tab.js')
  const base = {
    id: '@agnes-fde/misleading-name',
    source: { type: 'npm', ref: 'npm:community-kit' },
    provides: ['tool'],
    contributions: [],
    provenance: {
      source: { type: 'npm', ref: 'npm:community-kit' },
      integrity: 'sha256-test',
      signatureVerified: false,
      verification: 'unverified',
    },
  } as unknown as import('@agnes/protocol').PackageInstalledDescriptor
  const provenance = base.provenance
  if (!provenance) throw new Error('provenance fixture missing')
  expect(pluginSource(base)).toBe('community')
  expect(pluginSource({ ...base, presentation: { origin: 'official', rows: [] } })).toBe('community')
  expect(
    pluginSource({
      ...base,
      provenance: { ...provenance, source: { type: 'file', ref: 'file:./local' } },
    }),
  ).toBe('local')
  expect(
    pluginSource({
      ...base,
      provenance: { ...provenance, verification: 'official-ed25519', signatureVerified: true },
    }),
  ).toBe('official')
  expect(matchesPluginFilters(base, 'community', 'tool')).toBe(true)
  expect(matchesPluginFilters(base, 'official', 'tool')).toBe(false)
  expect(matchesPluginFilters(base, 'community', 'loop')).toBe(false)
})

it('owns installed Markdown by the active tab, package, locale and current backend connection', async () => {
  const packageA = {
    id: '@acme/package-a',
    source: { type: 'file', ref: 'file:/fixture/package-a' },
    version: '1.0.0',
    integrity: `sha256-${'a'.repeat(64)}`,
    actualIntegrity: `sha256-${'9'.repeat(64)}`,
    trusted: false,
    desired: 'installed-disabled',
    actual: 'not-running',
    blockers: [],
    contributions: [],
    metadata: {
      displayName: 'Package A',
      summary: 'Coordinates sample work.',
      description: 'An **author description**.',
      docsUrl: 'https://docs.example.test/package-a',
      locales: { 'zh-CN': { description: '作者的**纯文本**说明。' } },
    },
  } satisfies PackageInstalledDescriptor
  const { metadata: _metadata, ...base } = packageA
  const packageB = { ...base, id: '@acme/package-b', integrity: `sha256-${'b'.repeat(64)}` }
  const catalogEntry: PackageCatalogDescriptor = {
    id: packageA.id,
    version: packageA.version,
    integrity: packageA.integrity,
    source: packageA.source,
    metadata: packageA.metadata,
    license: 'MIT',
    contributions: [],
    compatibility: 'supported',
    sourceId: 'fixture',
    retrievedAt: '2026-11-26T00:00:00.000Z',
  }
  let packages: PackageInstalledDescriptor[] = [packageA, packageB]
  let context: AdminContext = {
    profile: 'local-dev',
    clientId: 'web-docs-test',
    authScope: 'auth.docs-test',
    permissions: ['packages.read'],
    features: ['packages.docs.v1'],
    docsConnectionEpoch: 'docs.first-connection',
    readOnly: false,
  }
  const pending: {
    params: PackageDocsGetParams & { docsConnectionEpoch: string }
    signal: AbortSignal | null | undefined
    respond(response: Response): void
  }[] = []
  let surfaceReply: Promise<Response> | undefined
  let replyToSurfaces: ((response: Response) => void) | undefined
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const path = String(input)
    if (path.endsWith('/overview')) return Response.json({ context, inventory: { packages } })
    if (path.endsWith('/surfaces')) return surfaceReply ?? Response.json({ surfaces: [] })
    if (path.endsWith('/catalog/list')) return Response.json({ items: [catalogEntry], nextCursor: null })
    if (path.endsWith('/docs/get'))
      return new Promise<Response>((respond) => {
        pending.push({ params: JSON.parse(String(init?.body)), signal: init?.signal, respond })
      })
    return new Response(null, { status: 404 })
  })
  const previousLanguage = document.documentElement.lang
  document.documentElement.lang = 'en'
  for (const id of ['plugin-detail', 'source-dialog', 'plugin-confirm']) {
    const dialog = document.createElement('dialog')
    dialog.id = id
    if (id === 'plugin-detail') dialog.dataset.presentation = 'page'
    document.body.append(dialog)
  }
  const host = document.body.appendChild(document.createElement('div'))
  let view: PluginAdminViewContext | undefined
  const mounted = mountPluginAdmin({
    surface: {
      host,
      render(current) {
        view = current
        return null
      },
    },
  })
  const docs = () => document.querySelector('[data-testid="plugin-docs-detail"]')
  const body = () => docs()?.querySelector('[data-testid="plugin-docs-markdown"]') ?? undefined
  const tab = (name: 'docs' | 'details') =>
    document.querySelector<HTMLElement>(`#plugin-detail [data-testid="plugin-${name}-tab"]`)
  const clickTab = async (name: 'docs' | 'details') => {
    await vi.waitFor(() => expect(tab(name)).not.toBeNull())
    await act(async () => tab(name)?.click())
  }
  const select = (item: PackageInstalledDescriptor | PackageCatalogDescriptor) =>
    act(async () => view?.selectItem(item))
  const read = async (index: number) => {
    await vi.waitFor(() => expect(pending).toHaveLength(index + 1))
    const request = pending[index]
    if (!request) throw new Error('Missing pending documentation read')
    return request
  }
  const article = (epoch: string, markdown: string) =>
    Response.json({ docsConnectionEpoch: epoch, found: true, locale: 'en', markdown })
  try {
    await act(async () => mounted.ready)
    await select(packageA)
    expect(pending).toHaveLength(0)
    await clickTab('docs')
    const original = await read(0)
    expect(original.params).toEqual({
      profile: 'local-dev',
      id: packageA.id,
      expectedIntegrity: packageA.integrity,
      locale: 'en',
      docsConnectionEpoch: 'docs.first-connection',
    })
    expect(docs()?.querySelector('p')?.textContent).toBe('An **author description**.')
    expect(docs()?.querySelector('strong')).toBeNull()
    expect(docs()?.querySelector('[role="status"]')?.textContent).toBe('Loading package documentation…')
    await act(async () => mounted.reload())
    expect(pending).toHaveLength(1)
    await act(async () => original.respond(article(original.params.docsConnectionEpoch, '# Old backend')))
    expect(body()?.querySelector('h1')?.textContent).toBe('Old backend')

    context = { ...context, docsConnectionEpoch: 'docs.second-connection' }
    await act(async () => mounted.reload())
    expect(body()).toBeUndefined()
    const oldInFlight = await read(1)
    context = { ...context, docsConnectionEpoch: 'docs.next-connection' }
    await act(async () => mounted.reload())
    const newConnection = await read(2)
    expect(newConnection.params).toEqual({
      ...oldInFlight.params,
      docsConnectionEpoch: 'docs.next-connection',
    })
    expect(oldInFlight.signal?.aborted).toBe(true)
    await act(async () => oldInFlight.respond(article(oldInFlight.params.docsConnectionEpoch, '# Too late')))
    expect(body()).toBeUndefined()

    await act(async () => {
      document.documentElement.lang = 'zh-CN'
      window.dispatchEvent(new Event('agnes:locale-changed'))
    })
    const translated = await read(3)
    expect(translated.params.locale).toBe('zh-CN')
    expect(newConnection.signal?.aborted).toBe(true)
    await act(async () =>
      newConnection.respond(article(newConnection.params.docsConnectionEpoch, '# Old language')),
    )
    expect(docs()?.querySelector('p')?.textContent).toBe('作者的**纯文本**说明。')
    expect(body()).toBeUndefined()
    await act(async () =>
      translated.respond(article(translated.params.docsConnectionEpoch, '# English fallback')),
    )
    expect(body()?.getAttribute('lang')).toBe('en')
    expect(body()?.querySelector('h1')?.textContent).toBe('English fallback')

    const updated = { ...packageA, version: '2.0.0', integrity: `sha256-${'c'.repeat(64)}` }
    packages = [updated, packageB]
    // The verified overview has both the new row and its context. An unrelated surface read must
    // not keep old Markdown visible or delay the new document request.
    surfaceReply = new Promise<Response>((resolve) => {
      replyToSurfaces = resolve
    })
    let updateRefresh: Promise<void> | undefined
    await act(async () => {
      updateRefresh = mounted.reload()
    })
    expect(body()).toBeUndefined()
    const updatedRead = await read(4)
    expect(updatedRead.params.expectedIntegrity).toBe(updated.integrity)
    await act(async () => {
      replyToSurfaces?.(Response.json({ surfaces: [] }))
      await updateRefresh
    })
    surfaceReply = undefined
    await act(async () =>
      updatedRead.respond(Response.json({ error: { message: 'Private diagnostics' } }, { status: 503 })),
    )
    expect(docs()?.textContent).not.toContain('Private diagnostics')
    expect(docs()?.querySelector('a')?.getAttribute('href')).toBe(packageA.metadata?.docsUrl)

    await clickTab('details')
    await clickTab('docs')
    const previousSelection = await read(5)
    await select(packageB)
    expect(previousSelection.signal?.aborted).toBe(true)
    expect(docs()).toBeNull()
    await clickTab('docs')
    const nextSelection = await read(6)
    expect(nextSelection.params.id).toBe(packageB.id)
    await act(async () => {
      previousSelection.respond(article(previousSelection.params.docsConnectionEpoch, '# Previous selection'))
      nextSelection.respond(
        Response.json({ found: false, docsConnectionEpoch: nextSelection.params.docsConnectionEpoch }),
      )
    })
    expect(body()).toBeUndefined()
    expect(docs()?.querySelector('[role="status"]')?.textContent).toBe('此软件包没有可用文档。')

    await clickTab('details')
    await clickTab('docs')
    const revoked = await read(7)
    const confirmation = document.querySelector<HTMLDialogElement>('#plugin-confirm')
    await act(async () =>
      view?.configureConfirm({
        title: 'Confirm a plugin change',
        description: 'Existing detail remains below this confirmation.',
        label: 'Confirm',
        run: async () => {},
      }),
    )
    expect(confirmation?.open).toBe(true)
    context = { ...context, permissions: [] }
    await act(async () => mounted.reload())
    await act(async () =>
      revoked.respond(article(revoked.params.docsConnectionEpoch, '# Permission revoked')),
    )
    expect(revoked.signal?.aborted).toBe(true)
    expect(tab('docs')).toBeNull()
    expect(confirmation?.open).toBe(true)
    await act(async () => view?.closeConfirm())
    expect(confirmation?.open).toBe(false)
    expect(tab('docs')).toBeNull()
    context = { ...context, permissions: ['packages.read'] }
    await act(async () => mounted.reload())
    expect(docs()).toBeNull()
    await clickTab('docs')
    const removed = await read(8)
    packages = [updated]
    await act(async () => mounted.reload())
    await act(async () => removed.respond(article(removed.params.docsConnectionEpoch, '# Uninstalled')))
    expect(removed.signal?.aborted).toBe(true)
    expect(docs()).toBeNull()

    await select(updated)
    await clickTab('docs')
    const downgrade = await read(9)
    await act(async () => downgrade.respond(new Response(null, { status: 404 })))
    expect(docs()?.querySelector('a')?.getAttribute('href')).toBe(packageA.metadata?.docsUrl)
    context = { ...context, features: [] }
    await act(async () => mounted.reload())
    expect(pending).toHaveLength(10)
    expect(docs()?.querySelector('a')).not.toBeNull()

    context = { ...context, features: ['packages.docs.v1'], docsConnectionEpoch: 'docs.restored-connection' }
    await act(async () => mounted.reload())
    const restored = await read(10)
    expect(restored.params).toEqual({
      ...downgrade.params,
      docsConnectionEpoch: 'docs.restored-connection',
    })
    await act(async () => mounted.reload())
    expect(pending).toHaveLength(11)
    await act(async () => view?.selectTab('discover'))
    await select(catalogEntry)
    await clickTab('docs')
    expect(restored.signal?.aborted).toBe(true)
    await act(async () => restored.respond(article(restored.params.docsConnectionEpoch, '# Installed only')))
    expect(body()).toBeUndefined()
    expect(docs()?.querySelector('a')).not.toBeNull()
    expect(pending).toHaveLength(11)
  } finally {
    replyToSurfaces?.(Response.json({ surfaces: [] }))
    await act(async () => mounted.dispose())
    document.documentElement.lang = previousLanguage
    fetcher.mockRestore()
  }
})

it('coalesces pending-review reads and rejects a response invalidated in flight', async () => {
  const { PluginAdminApi } = await import('@agnes/web-admin/admin/plugins/api')
  const { PluginsPage } = await import('../src/pages/plugins-page.js')
  const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({}))
  const adminContext = {
    profile: 'synthetic',
    clientId: 'web',
    permissions: ['packages.read' as const],
    readOnly: false,
  }
  vi.spyOn(PluginAdminApi, 'context').mockResolvedValue(adminContext)
  vi.spyOn(PluginAdminApi, 'overview').mockResolvedValue({
    context: adminContext,
    inventory: { packages: [] },
  })
  vi.spyOn(PluginAdminApi.prototype, 'list').mockResolvedValue({ packages: [] } as never)
  vi.spyOn(PluginAdminApi.prototype, 'treeList').mockResolvedValue({ nodes: [] } as never)
  vi.spyOn(PluginAdminApi.prototype, 'surfaceLinks').mockResolvedValue({ surfaces: [] })
  vi.spyOn(PluginAdminApi.prototype, 'runtime').mockRejectedValue(new Error('optional'))
  vi.spyOn(PluginAdminApi.prototype, 'composition').mockRejectedValue(new Error('optional'))
  vi.spyOn(PluginAdminApi.prototype, 'catalog').mockResolvedValue({ items: [], nextCursor: null })
  const pins = vi.spyOn(PluginAdminApi.prototype, 'pinsInspect').mockRejectedValue(new Error('forbidden'))
  let hidden = false
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => (hidden ? 'hidden' : 'visible'))
  const reads: ((value: unknown) => void)[] = []
  const failures: ((reason: Error) => void)[] = []
  vi.spyOn(PluginAdminApi.prototype, 'candidatesList').mockImplementation(
    () =>
      new Promise((resolve, reject) => {
        reads.push(resolve as (value: unknown) => void)
        failures.push(reject)
      }),
  )
  for (const id of ['plugin-detail', 'source-dialog', 'plugin-confirm']) {
    const dialog = document.createElement('dialog')
    dialog.id = id
    document.body.append(dialog)
  }
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const context = {
    t: (key: string) => key,
    data: { call: async () => ({}), sessionId: () => undefined, openSettings() {}, startDraft() {} },
  }
  const badge = () => host.querySelector('[data-testid="plugins-tab-review"]')?.textContent
  try {
    await act(async () => root.render(createElement(PluginsPage, { context })))
    await vi.waitFor(() => expect(reads.length).toBe(1))
    await act(async () => reads[0]?.({ candidates: [] }))
    expect(pins).not.toHaveBeenCalled()
    expect(host.querySelector('[data-testid="plugin-held-versions"]')).toBeNull()
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(reads).toHaveLength(1)
    await act(async () => window.dispatchEvent(new Event('agnes:candidates-changed')))
    await vi.waitFor(() => expect(reads.length).toBe(2))
    await act(async () => window.dispatchEvent(new Event('agnes:candidate-count-changed')))
    // True invalidations are queued, never read in parallel or accepted as an older snapshot.
    expect(reads).toHaveLength(2)
    await act(async () => reads[1]?.({ candidates: [{ state: 'review' }] }))
    expect(badge()).not.toContain('1')
    await vi.waitFor(() => expect(reads).toHaveLength(3))
    await act(async () => reads[2]?.({ candidates: [{ state: 'review' }, { state: 'review' }] }))
    await vi.waitFor(() => expect(badge()).toContain('2'))
    await act(async () => window.dispatchEvent(new Event('agnes:candidates-changed')))
    expect(reads).toHaveLength(4)
    await act(async () => failures[3]?.(new Error('unavailable')))
    expect(badge()).toContain('2')
    hidden = true
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
      window.dispatchEvent(new Event('agnes:candidates-changed'))
    })
    expect(reads).toHaveLength(4)
    hidden = false
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
      window.dispatchEvent(new Event('focus'))
    })
    expect(reads).toHaveLength(5)
    await act(async () => reads[4]?.({ candidates: [{ state: 'review' }] }))
    expect(badge()).toContain('1')
  } finally {
    await act(async () => root.unmount())
    fetcher.mockRestore()
    vi.restoreAllMocks()
  }
})

it('re-reads the retained review inbox each time its tab is shown again', async () => {
  const { PluginAdminApi } = await import('@agnes/web-admin/admin/plugins/api')
  const { PluginsPage } = await import('../src/pages/plugins-page.js')
  const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({}))
  const adminContext = {
    profile: 'synthetic',
    clientId: 'web',
    permissions: ['packages.read' as const],
    readOnly: false,
  }
  vi.spyOn(PluginAdminApi, 'context').mockResolvedValue(adminContext)
  vi.spyOn(PluginAdminApi, 'overview').mockResolvedValue({
    context: adminContext,
    inventory: { packages: [] },
  })
  vi.spyOn(PluginAdminApi.prototype, 'list').mockResolvedValue({ packages: [] } as never)
  vi.spyOn(PluginAdminApi.prototype, 'treeList').mockResolvedValue({ nodes: [] } as never)
  vi.spyOn(PluginAdminApi.prototype, 'surfaceLinks').mockResolvedValue({ surfaces: [] })
  vi.spyOn(PluginAdminApi.prototype, 'runtime').mockRejectedValue(new Error('optional'))
  vi.spyOn(PluginAdminApi.prototype, 'composition').mockRejectedValue(new Error('optional'))
  vi.spyOn(PluginAdminApi.prototype, 'catalog').mockResolvedValue({ items: [], nextCursor: null })
  vi.spyOn(PluginAdminApi.prototype, 'pinsInspect').mockRejectedValue(new Error('forbidden'))
  vi.spyOn(PluginAdminApi.prototype, 'candidatesList').mockResolvedValue({ candidates: [] } as never)
  for (const id of ['plugin-detail', 'source-dialog', 'plugin-confirm']) {
    const dialog = document.createElement('dialog')
    dialog.id = id
    document.body.append(dialog)
  }
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const data = { call: async () => ({}), sessionId: () => undefined, openSettings() {}, startDraft() {} }
  const show = (tab: string) =>
    act(async () =>
      root.render(
        createElement(PluginsPage, { context: { t: (key: string) => key, data, selection: { tab } } }),
      ),
    )
  const changed = vi.fn()
  window.addEventListener('agnes:candidates-changed', changed)
  try {
    // The first visit mounts the inbox, which reads on its own.
    await show('review')
    expect(changed).not.toHaveBeenCalled()
    await show('plugins')
    expect(changed).not.toHaveBeenCalled()
    // Shown again, the retained inbox is told to re-read instead of keeping its first list.
    await show('review')
    expect(changed).toHaveBeenCalledTimes(1)
  } finally {
    window.removeEventListener('agnes:candidates-changed', changed)
    await act(async () => root.unmount())
    fetcher.mockRestore()
    vi.restoreAllMocks()
  }
})

describe('dynamic channels tab visibility and recovery', () => {
  const makeChannelPackage = (
    overrides: Partial<PackageInstalledDescriptor> = {},
  ): PackageInstalledDescriptor => ({
    id: '@acme/channel-feishu',
    version: '1.0.0',
    source: { type: 'npm', ref: 'npm:@acme/channel-feishu@1.0.0' },
    integrity: `sha256-${'a'.repeat(64)}`,
    capabilityHash: 'b'.repeat(64),
    trusted: true,
    desired: 'installed-disabled',
    actual: 'not-running',
    provides: ['channel'],
    contributions: [],
    blockers: [],
    metadata: { displayName: 'Feishu Channel', summary: 'Connect Feishu bots', description: 'Feishu' },
    ...overrides,
  })

  async function mountPluginsPage(options: {
    selection?: Record<string, unknown>
    packages?: () => PackageInstalledDescriptor[]
    availability: () => {
      providers: unknown[]
      installedChannels: {
        packageId: string
        state: 'active' | 'disabled' | 'failed' | 'untrusted'
        displayName?: string
      }[]
    }
    overview?: () => unknown
  }) {
    const { PluginAdminApi } = await import('@agnes/web-admin/admin/plugins/api')
    const { homeNavigation } = await import('@agnes/web-client')
    const { PluginsPage } = await import('../src/pages/plugins-page.js')
    const adminContext = {
      profile: 'synthetic',
      clientId: 'web',
      permissions: ['packages.read' as const, 'packages.activate' as const, 'packages.trust' as const],
      readOnly: false,
    }
    const readPackages = () => options.packages?.() ?? []
    const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({}))
    vi.spyOn(PluginAdminApi, 'context').mockResolvedValue(adminContext)
    vi.spyOn(PluginAdminApi, 'overview').mockImplementation(async () => ({
      context: adminContext,
      inventory: { packages: readPackages() },
    }))
    vi.spyOn(PluginAdminApi.prototype, 'list').mockImplementation(
      async () => ({ packages: readPackages() }) as never,
    )
    vi.spyOn(PluginAdminApi.prototype, 'treeList').mockResolvedValue({ nodes: [] } as never)
    vi.spyOn(PluginAdminApi.prototype, 'surfaceLinks').mockResolvedValue({ surfaces: [] })
    vi.spyOn(PluginAdminApi.prototype, 'runtime').mockRejectedValue(new Error('optional'))
    vi.spyOn(PluginAdminApi.prototype, 'composition').mockRejectedValue(new Error('optional'))
    vi.spyOn(PluginAdminApi.prototype, 'catalog').mockResolvedValue({ items: [], nextCursor: null })
    vi.spyOn(PluginAdminApi.prototype, 'candidatesList').mockResolvedValue({ candidates: [] } as never)
    const call = vi.fn(async (method: string) => {
      if (method === 'channels.availability') return options.availability()
      if (method === 'channels.overview') return options.overview?.() ?? { channels: [], sessions: [] }
      return {}
    })
    for (const id of ['plugin-detail', 'source-dialog', 'plugin-confirm']) {
      const dialog = document.createElement('dialog')
      dialog.id = id
      document.body.append(dialog)
    }
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    const render = async (selection = options.selection) => {
      await act(async () =>
        root.render(
          createElement(PluginsPage, {
            context: {
              t: (key: string) => key,
              ...(selection ? { selection } : {}),
              data: {
                call,
                sessionId: () => undefined,
                openSettings() {},
                startDraft() {},
              },
            },
          }),
        ),
      )
    }
    await render()
    return {
      host,
      call,
      homeNavigation,
      render,
      cleanup: async () => {
        await act(async () => root.unmount())
        homeNavigation.close()
        fetcher.mockRestore()
        vi.restoreAllMocks()
      },
    }
  }

  it('hides the Channels tab when 0 channel packages are installed and guides deep-links to the channel market', async () => {
    const mounted = await mountPluginsPage({
      selection: { tab: 'plugins' },
      availability: () => ({ providers: [], installedChannels: [] }),
    })
    try {
      await vi.waitFor(() =>
        expect(mounted.call.mock.calls.some(([method]) => method === 'channels.availability')).toBe(true),
      )
      expect(mounted.host.querySelector('[data-testid="plugins-tab-channels"]')).toBeNull()
      expect(mounted.call.mock.calls.some(([method]) => method === 'channels.context')).toBe(false)

      // Direct deep-link to ?page=plugins&tab=channels shows install guidance without crashing.
      await mounted.render({ tab: 'channels' })
      await vi.waitFor(() =>
        expect(mounted.host.querySelector('[data-testid="channels-install-guidance"]')).not.toBeNull(),
      )
      expect(mounted.host.querySelector('[data-testid="plugins-tab-channels"]')).toBeNull()
      const tabs = mounted.host.querySelectorAll<HTMLButtonElement>('.plugins-page-tabs [role="tab"]')
      const stops = () => [...tabs].filter((tab) => tab.tabIndex === 0)
      expect(stops()).toEqual([tabs[0]])
      tabs[1]?.focus()
      expect(stops()).toEqual([tabs[1]])
      tabs[1]?.blur()
      expect(stops()).toEqual([tabs[0]])
      const cta = mounted.host.querySelector<HTMLButtonElement>('[data-testid="channels-browse-market"]')
      expect(cta).not.toBeNull()
      await act(async () => cta!.click())
      expect(mounted.homeNavigation.getSnapshot()).toEqual({
        id: 'plugins',
        selection: { tab: 'market', kind: 'channel' },
      })
      const filter = (tab: string) =>
        mounted.host.querySelector(`[data-plugin-tab="${tab}"] [data-testid="plugin-filter"]`)
      await mounted.render({ tab: 'market', kind: 'channel' })
      await vi.waitFor(() =>
        expect(filter('market')?.querySelector('[role="status"]')?.textContent).toBe('1'),
      )
      await mounted.render({ tab: 'plugins' })
      await vi.waitFor(() => expect(filter('plugins')).toBeTruthy())
      await vi.waitFor(() => expect(filter('plugins')?.querySelector('[role="status"]')).toBeNull())
    } finally {
      await mounted.cleanup()
    }
  })

  it.each(['disabled', 'failed', 'untrusted'] as const)(
    'keeps the Channels tab visible and surfaces recovery controls for a %s channel package',
    async (state) => {
      const pkg = makeChannelPackage({
        trusted: state !== 'untrusted',
        desired: state === 'failed' ? 'enabled' : 'installed-disabled',
        actual: state === 'failed' ? 'failed' : 'not-running',
      })
      const mounted = await mountPluginsPage({
        selection: { tab: 'channels' },
        packages: () => [pkg],
        availability: () => ({
          providers: [],
          installedChannels: [{ packageId: pkg.id, state, displayName: 'Feishu Channel' }],
        }),
      })
      try {
        await vi.waitFor(() =>
          expect(mounted.host.querySelector('[data-testid="plugins-tab-channels"]')).not.toBeNull(),
        )
        await vi.waitFor(() =>
          expect(
            mounted.host.querySelector(`[data-testid="channel-package-banner-${state}"]`),
          ).not.toBeNull(),
        )
        expect(mounted.host.textContent).toContain('Feishu Channel')
        if (state === 'disabled') {
          expect(mounted.host.querySelector('[data-testid="channel-package-enable"]')).not.toBeNull()
        } else if (state === 'untrusted') {
          expect(mounted.host.querySelector('[data-testid="channel-package-review"]')).not.toBeNull()
        } else {
          expect(mounted.host.querySelector('[data-testid="channel-package-inspect"]')).not.toBeNull()
        }
        // Topbar refresh on the Channels tab dispatches agnes-channels-changed and refreshes availability.
        const channelEvents = vi.fn()
        window.addEventListener('agnes-channels-changed', channelEvents)
        const availBefore = mounted.call.mock.calls.filter(([m]) => m === 'channels.availability').length
        try {
          const refreshButton = mounted.host.querySelector<HTMLButtonElement>(
            '[data-testid="plugins-refresh"]',
          )
          expect(refreshButton?.disabled).toBe(false)
          await act(async () => refreshButton!.click())
          expect(channelEvents).toHaveBeenCalledTimes(1)
          await vi.waitFor(() =>
            expect(
              mounted.call.mock.calls.filter(([m]) => m === 'channels.availability').length,
            ).toBeGreaterThan(availBefore),
          )
        } finally {
          window.removeEventListener('agnes-channels-changed', channelEvents)
        }
      } finally {
        await mounted.cleanup()
      }
    },
  )

  it('updates Channels tab visibility immediately on agnes:plugins-invalidated without waiting for a 5s timer', async () => {
    let installed: {
      packageId: string
      state: 'active' | 'disabled' | 'failed' | 'untrusted'
      displayName?: string
    }[] = []
    const mounted = await mountPluginsPage({
      selection: { tab: 'plugins' },
      availability: () => ({ providers: [], installedChannels: installed }),
    })
    try {
      await vi.waitFor(() =>
        expect(mounted.call.mock.calls.some(([method]) => method === 'channels.availability')).toBe(true),
      )
      expect(mounted.host.querySelector('[data-testid="plugins-tab-channels"]')).toBeNull()

      installed = [{ packageId: '@acme/channel-feishu', state: 'active', displayName: 'Feishu' }]
      await act(async () => window.dispatchEvent(new Event('agnes:plugins-invalidated')))
      await vi.waitFor(() =>
        expect(mounted.host.querySelector('[data-testid="plugins-tab-channels"]')).not.toBeNull(),
      )

      installed = []
      await act(async () => window.dispatchEvent(new Event('agnes:plugins-invalidated')))
      await vi.waitFor(() =>
        expect(mounted.host.querySelector('[data-testid="plugins-tab-channels"]')).toBeNull(),
      )
    } finally {
      await mounted.cleanup()
    }
  })

  it('suspends the retained Channels panel when switching tabs and resumes on return', async () => {
    vi.useFakeTimers()
    const overview = vi.fn(() => ({ channels: [], sessions: [] }))
    const mounted = await mountPluginsPage({
      selection: { tab: 'channels' },
      availability: () => ({ providers: [], installedChannels: [{ packageId: 'chat', state: 'active' }] }),
      overview,
    })
    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5100)
      })
      expect(overview.mock.calls.length).toBeGreaterThan(1)
      await mounted.render({ tab: 'review' })
      overview.mockClear()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15000)
      })
      expect(overview).not.toHaveBeenCalled()
      await mounted.render({ tab: 'channels' })
      expect(overview).toHaveBeenCalled()
    } finally {
      await mounted.cleanup()
      vi.useRealTimers()
    }
  })

  it('does not poll channels.overview while inactive', async () => {
    vi.useFakeTimers()
    const { useChannelOverview } = await import('../src/pages/channel-model.js')
    const call = vi.fn(async () => ({ channels: [], sessions: [] }))
    const data = { call } as unknown as HomePageData
    function Probe({ active }: { active: boolean }) {
      useChannelOverview(data, active)
      return null
    }
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    try {
      await act(async () => root.render(createElement(Probe, { active: false })))
      await vi.advanceTimersByTimeAsync(15_000)
      expect(call).not.toHaveBeenCalled()
      await act(async () => root.render(createElement(Probe, { active: true })))
      expect(call).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(5_000)
      expect(call).toHaveBeenCalledTimes(2)
      await act(async () => root.render(createElement(Probe, { active: false })))
      await vi.advanceTimersByTimeAsync(15_000)
      expect(call).toHaveBeenCalledTimes(2)
    } finally {
      await act(async () => root.unmount())
      vi.useRealTimers()
    }
  })
})

it('opens displayed pages from plugin detail for a sidebar-only additive plugin without application metadata', async () => {
  const { PluginAdminApi } = await import('@agnes/web-admin/admin/plugins/api')
  const { ADMIN_FEATURES } = await import('@agnes/web-admin/admin/plugins/types')
  const { homeEntries, homeNavigation } = await import('@agnes/web-client')
  const { PluginsPage } = await import('../src/pages/plugins-page.js')
  const previousLanguage = document.documentElement.lang
  document.documentElement.lang = 'en'
  const approval = {
    approvalId: 'approval-sidebar-1',
    approvedAt: '2026-12-14T00:00:00.000Z',
    packageId: '@fixture/sidebar-only',
    moduleClientId: 'sidebar-panel',
    rowId: 'web:@fixture/sidebar-only:sidebar-panel',
  }
  const sidebarPlugin: PackageInstalledDescriptor = {
    id: approval.packageId,
    version: '1.0.0',
    source: { type: 'file', ref: 'file:./sidebar-only.tgz' },
    integrity: `sha256-${'a'.repeat(64)}`,
    capabilityHash: 'b'.repeat(64),
    trusted: true,
    desired: 'enabled',
    actual: 'running',
    blockers: [],
    contributions: [],
    additiveUiEligible: true,
    metadata: {
      displayName: 'Sidebar Only Plugin',
      summary: 'Adds a sidebar page without an application declaration.',
      description: 'Sidebar only.',
    },
  }
  const adminContext = {
    profile: 'local-dev',
    clientId: 'web-sidebar-test',
    permissions: ['packages.read' as const, 'packages.activate' as const],
    features: [ADMIN_FEATURES.additiveUi],
    readOnly: false,
  }
  const runtimeState = new Map([
    [
      approval.rowId,
      {
        rowId: approval.rowId,
        packageId: sidebarPlugin.id,
        phase: 'active' as const,
        revision: sidebarPlugin.integrity,
      },
    ],
  ])
  const disposeOwnPage = homeEntries.registerAdditive(
    sidebarPlugin.id,
    {
      id: 'sidebar-page',
      icon: 'puzzle',
      titleKey: 'Sidebar page',
      order: 10,
      placement: 'primary',
      component: () => null,
    },
    { approvedAt: approval.approvedAt, owner: approval.rowId, index: 0 },
    () => {},
  )
  const disposeOtherPage = homeEntries.registerAdditive(
    '@fixture/other-plugin',
    {
      id: 'other-page',
      icon: 'puzzle',
      titleKey: 'Other page',
      order: 20,
      placement: 'primary',
      component: () => null,
    },
    { approvedAt: approval.approvedAt, owner: 'web:@fixture/other-plugin:other-panel', index: 0 },
    () => {},
  )
  const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({}))
  vi.spyOn(PluginAdminApi, 'context').mockResolvedValue(adminContext)
  vi.spyOn(PluginAdminApi, 'overview').mockResolvedValue({
    context: adminContext,
    inventory: { packages: [sidebarPlugin] },
  })
  vi.spyOn(PluginAdminApi.prototype, 'list').mockResolvedValue({ packages: [sidebarPlugin] } as never)
  vi.spyOn(PluginAdminApi.prototype, 'treeList').mockResolvedValue({ nodes: [] } as never)
  vi.spyOn(PluginAdminApi.prototype, 'surfaceLinks').mockResolvedValue({ surfaces: [] })
  vi.spyOn(PluginAdminApi.prototype, 'runtime').mockRejectedValue(new Error('optional'))
  vi.spyOn(PluginAdminApi.prototype, 'composition').mockRejectedValue(new Error('optional'))
  vi.spyOn(PluginAdminApi.prototype, 'catalog').mockResolvedValue({ items: [], nextCursor: null })
  vi.spyOn(PluginAdminApi.prototype, 'candidatesList').mockResolvedValue({ candidates: [] } as never)
  vi.spyOn(PluginAdminApi.prototype, 'listAdditiveUiApprovals').mockResolvedValue({
    approvals: [approval],
  })
  for (const id of ['plugin-detail', 'source-dialog', 'plugin-confirm']) {
    const dialog = document.createElement('dialog')
    dialog.id = id
    document.body.append(dialog)
  }
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(async () =>
      root.render(
        createElement(PluginsPage, {
          context: {
            t: (key: string) => key,
            selection: { tab: 'plugins' },
            data: {
              call: async (method: string) =>
                method === 'channels.availability' ? { providers: [], installedChannels: [] } : {},
              sessionId: () => undefined,
              openSettings() {},
              startDraft() {},
              plugins: {
                runtime: {
                  snapshot: () => runtimeState,
                  subscribe: () => () => undefined,
                  reconcileNow: async () => {},
                  invalidate: async () => {},
                },
              },
            },
          },
        }),
      ),
    )
    await vi.waitFor(() =>
      expect(host.querySelector(`[data-plugin-id="${sidebarPlugin.id}"]`)).not.toBeNull(),
    )
    const openDetailButton = [
      ...host.querySelectorAll<HTMLButtonElement>(`[data-plugin-id="${sidebarPlugin.id}"] button`),
    ].find((button) => button.textContent?.includes('Sidebar Only Plugin'))
    if (!openDetailButton) throw new Error('Missing sidebar-only plugin detail trigger')
    await act(async () => openDetailButton.click())
    const openPageButton = () =>
      [...document.querySelectorAll<HTMLButtonElement>('[data-testid="additive-ui-detail"] button')].find(
        (button) => button.textContent === 'Open sidebar-page',
      )
    await vi.waitFor(() => expect(openPageButton()).toBeDefined())
    expect(document.querySelector('[data-testid="additive-ui-detail"]')?.textContent).not.toContain(
      'Open other-page',
    )
    await act(async () => openPageButton()?.click())
    expect(homeNavigation.getSnapshot()).toEqual({
      id: 'sidebar-page',
      pageRef: `${sidebarPlugin.id}#sidebar-page`,
    })
  } finally {
    await act(async () => root.unmount())
    disposeOwnPage()
    disposeOtherPage()
    homeNavigation.close()
    document.documentElement.lang = previousLanguage
    fetcher.mockRestore()
    vi.restoreAllMocks()
  }
})

it('binds market wheel scroll motion even when the catalog transitions from loading/empty to populated rows', async () => {
  const scrollport = document.createElement('div')
  scrollport.id = 'home-page'
  const panel = document.createElement('section')
  panel.setAttribute('data-plugin-tab', 'market')
  scrollport.append(panel)
  document.body.append(scrollport)
  const root = createRoot(panel)
  let catalog: PackageCatalogDescriptor[] = []
  let loading = true
  const view = {
    tab: 'discover',
    state: {
      get loading() {
        return loading
      },
      error: '',
      get catalog() {
        return catalog
      },
      installed: [],
      nextCursor: undefined,
    },
    query: '',
    queryRaw: '',
    kind: '',
    t: (key: string) => key,
    purposeText: (key: string) => key,
    render: () => {},
    can: () => true,
    canEffect: () => true,
    inspecting: () => false,
    inspectFailure: () => undefined,
    primaryAction: () => ({ disabled: false, run: () => undefined }),
    loadCatalog: vi.fn(async () => {}),
    inspect: vi.fn(async () => ({})),
  } as unknown as PluginView
  try {
    await act(async () => root.render(createElement(MarketTab, { view, t: (key) => key })))
    expect(panel.querySelector('[data-testid="market-list"]')).toBeNull()
    loading = false
    catalog = [
      {
        id: '@acme/cold-loaded',
        version: '1.0.0',
        source: { type: 'file', ref: 'file:./cold' },
        integrity: `sha256-${'c'.repeat(64)}`,
        compatible: true,
        provides: ['tool'],
      } as unknown as PackageCatalogDescriptor,
    ]
    await act(async () => root.render(createElement(MarketTab, { view, t: (key) => key })))
    expect(panel.querySelector('[data-testid="market-list"]')).not.toBeNull()
    scrollport.dispatchEvent(new Event('wheel', { bubbles: true }))
    expect(panel.hasAttribute('data-wheel-scrolling')).toBe(true)
  } finally {
    await act(async () => root.unmount())
    scrollport.remove()
  }
})

describe('community plugin install and update hints', () => {
  it('compares strict SemVer 2.0 versions and rejects invalid strings', () => {
    expect(compareSemver('1.0.0', '1.0.0')).toBe(0)
    expect(compareSemver('2.0.0', '1.9.9')).toBe(1)
    expect(compareSemver('1.10.0', '1.2.0')).toBe(1)
    expect(compareSemver('1.0.1', '1.0.2')).toBe(-1)
    expect(compareSemver('1.0.0', '1.0.0-rc.1')).toBe(1)
    expect(compareSemver('1.0.0-alpha', '1.0.0')).toBe(-1)
    expect(compareSemver('1.0.0-alpha.2', '1.0.0-alpha.10')).toBe(-1)
    expect(compareSemver('1.0.0-1', '1.0.0-alpha')).toBe(-1)
    expect(compareSemver('1.0.0-alpha', '1.0.0-alpha.1')).toBe(-1)
    expect(compareSemver('1.0.0-alpha.beta', '1.0.0-beta')).toBe(-1)
    expect(compareSemver('1.0.0+build.1', '1.0.0+build.2')).toBe(0)
    expect(compareSemver('1.0.0-alpha+001', '1.0.0-alpha+002')).toBe(0)
    for (const invalid of [
      'v1.0.0',
      '01.0.0',
      '1.02.0',
      '1.0.03',
      '1.0.0-01',
      '1.0',
      '1.0.0-',
      '1.0.0+',
      '1.0.0-alpha..1',
      ' 1.0.0',
      'not-a-version',
    ]) {
      expect(compareSemver(invalid, '1.0.0'), invalid).toBeNull()
      expect(compareSemver('1.0.0', invalid), invalid).toBeNull()
    }
  })

  it('shows installed and update hints on community cards and version-aware check actions in the drawer', async () => {
    const pin = (ch: string) => ch.repeat(40)
    const gitSource = (repo: string, ch: string) => ({
      type: 'git' as const,
      ref: `git:https://github.com/${repo}.git#${pin(ch)}`,
    })
    const installedEntry = (
      id: string,
      version: string,
      overrides: Partial<PackageInstalledDescriptor> = {},
    ): PackageInstalledDescriptor => ({
      id,
      version,
      source: gitSource(id, '1'),
      integrity: `sha256-${'a'.repeat(64)}`,
      trusted: true,
      desired: 'enabled',
      actual: 'running',
      contributions: [],
      blockers: [],
      ...overrides,
    })

    const community: NonNullable<PackageCatalogPage['communityIndex']> = {
      state: 'ready',
      error: null,
      totalReported: 7,
      lastSuccessAt: '2026-04-01T00:00:00Z',
      nextAttemptAt: null,
      items: [
        {
          id: 'acme/uninstalled',
          name: 'acme/uninstalled',
          fullName: 'acme/uninstalled',
          description: 'Uninstalled plugin',
          author: 'Acme',
          versions: [
            {
              version: '1.2.0',
              source: gitSource('acme/uninstalled', 'a'),
              compatibility: { kind: 'declared-compatible', range: '>=1.0.0' },
            },
          ],
        },
        {
          id: 'acme/same-version',
          name: 'acme/same-version',
          fullName: 'acme/same-version',
          description: 'Up-to-date plugin',
          author: 'Acme',
          versions: [
            {
              version: '1.2.0',
              source: gitSource('acme/same-version', 'b'),
              compatibility: { kind: 'declared-compatible', range: '>=1.0.0' },
            },
          ],
        },
        {
          id: 'acme/updatable',
          name: 'acme/updatable',
          fullName: 'acme/updatable',
          description: 'Updatable plugin',
          author: 'Acme',
          versions: [
            {
              version: '2.0.0',
              source: gitSource('acme/updatable', 'c'),
              compatibility: { kind: 'declared-compatible', range: '>=1.0.0' },
            },
            {
              version: '1.5.0',
              source: gitSource('acme/updatable', 'd'),
              compatibility: { kind: 'declared-compatible', range: '>=1.0.0' },
            },
            {
              version: '1.0.0',
              source: gitSource('acme/updatable', 'e'),
              compatibility: { kind: 'declared-compatible', range: '>=1.0.0' },
            },
          ],
        },
        {
          id: 'acme/newer-local',
          name: 'acme/newer-local',
          fullName: 'acme/newer-local',
          description: 'Installed newer than market',
          author: 'Acme',
          versions: [
            {
              version: '1.1.0',
              source: gitSource('acme/newer-local', 'f'),
              compatibility: { kind: 'declared-compatible', range: '>=1.0.0' },
            },
          ],
        },
        {
          id: 'acme/incompatible-update',
          name: 'acme/incompatible-update',
          fullName: 'acme/incompatible-update',
          description: 'Incompatible newer release',
          author: 'Acme',
          versions: [
            {
              version: '3.0.0',
              source: gitSource('acme/incompatible-update', '2'),
              compatibility: { kind: 'incompatible', range: '^9.0.0' },
            },
          ],
        },
        {
          id: 'acme/bundled-same-id',
          name: 'acme/bundled-same-id',
          fullName: 'acme/bundled-same-id',
          description: 'Bundled plugin with matching id',
          author: 'Acme',
          versions: [
            {
              version: '2.0.0',
              source: gitSource('acme/bundled-same-id', '3'),
              compatibility: { kind: 'declared-compatible', range: '>=1.0.0' },
            },
          ],
        },
        {
          id: 'acme/local-file-same-id',
          name: 'acme/local-file-same-id',
          fullName: 'acme/local-file-same-id',
          description: 'Local file plugin with matching id',
          author: 'Acme',
          versions: [
            {
              version: '2.0.0',
              source: gitSource('acme/local-file-same-id', '4'),
              compatibility: { kind: 'declared-compatible', range: '>=1.0.0' },
            },
          ],
        },
      ],
    }

    const installed: PackageInstalledDescriptor[] = [
      installedEntry('acme/same-version', '1.2.0'),
      installedEntry('acme/updatable', '1.5.0'),
      installedEntry('acme/newer-local', '2.0.0'),
      installedEntry('acme/incompatible-update', '1.0.0'),
      installedEntry('acme/bundled-same-id', '1.0.0', {
        source: { type: 'file', ref: 'file:./bundled-plugins/acme-bundled' },
        presentation: { origin: 'official', rows: [] },
      }),
      installedEntry('acme/local-file-same-id', '1.0.0', {
        source: { type: 'file', ref: 'file:./local/acme-local' },
      }),
    ]

    const fetcher = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('No external fetch expected'))
    const inspect = vi.fn()
    const t = (key: string, vars?: Readonly<Record<string, string | number>>) =>
      vars ? `${key} ${JSON.stringify(vars)}` : key
    const view = {
      state: {
        community,
        communityVersion: 3,
        catalog: [],
        installed,
        loading: false,
      },
      api: { catalog: vi.fn(async () => ({ items: [], nextCursor: null, community })) },
      refreshCommunity: vi.fn(async () => {}),
      tab: 'discover',
      query: '',
      queryRaw: '',
      kind: '',
      t,
      purposeText: t,
      render: () => {},
      can: () => true,
      canEffect: () => true,
      inspecting: () => false,
      inspectFailure: () => undefined,
      primaryAction: () => ({ disabled: false, run: () => undefined }),
      loadCatalog: vi.fn(async () => {}),
      inspect,
    } as unknown as PluginView

    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    let notifyTail: ((isIntersecting: boolean) => void) | undefined
    const cardByTitle = (name: string) =>
      [...host.querySelectorAll<HTMLElement>('[data-testid="community-card"]')].find((card) =>
        card.textContent?.includes(name),
      )!
    const details = () => document.querySelector('[data-testid="community-details"]')
    const drawerActionButton = () =>
      document.querySelector<HTMLButtonElement>('[role="dialog"] [data-testid="community-inspect"]')
    const closeDrawer = async () => {
      await act(async () =>
        document.querySelector<HTMLButtonElement>('[aria-label="community.close"]')?.click(),
      )
      await vi.waitFor(() => expect(details()).toBeNull())
    }
    const selectDrawerVersion = (version: string) =>
      choosePluginOption(details()?.querySelector('[data-testid="community-version-picker"]'), `v${version}`)

    try {
      vi.stubGlobal(
        'IntersectionObserver',
        class {
          constructor(private readonly callback: IntersectionObserverCallback) {}
          observe(target: Element) {
            if (!target.matches('.plugins-page-gallery-tail')) return
            notifyTail = (isIntersecting) =>
              this.callback(
                [{ target, isIntersecting } as IntersectionObserverEntry],
                this as unknown as IntersectionObserver,
              )
          }
          disconnect() {
            notifyTail = undefined
          }
        },
      )
      flushSync(() => root.render(createElement(MarketTab, { view, t })))
      await vi.waitFor(() => expect(notifyTail).toBeDefined())
      await act(async () => notifyTail?.(true))
      expect(host.querySelectorAll('[data-testid="community-card"]')).toHaveLength(7)

      const uninstalledCard = cardByTitle('acme/uninstalled')
      expect(uninstalledCard.textContent).toContain('1.2.0')
      expect(uninstalledCard.textContent).not.toContain('community.installed')
      expect(uninstalledCard.textContent).not.toContain('community.updateAvailable')
      const uninstalledBtn = uninstalledCard.querySelector<HTMLButtonElement>(
        '[data-testid="community-view"]',
      )!
      expect(uninstalledBtn.textContent).toBe('community.view')
      await act(async () => uninstalledBtn.click())
      await vi.waitFor(() => expect(details()).not.toBeNull())
      expect(details()?.textContent).not.toContain('community.installedVersion')
      const uninstalledAction = drawerActionButton()!
      expect(uninstalledAction.textContent).toBe('community.check')
      expect(uninstalledAction.disabled).toBe(false)
      await act(async () => uninstalledAction.click())
      expect(inspect).toHaveBeenCalledTimes(1)
      expect(inspect).toHaveBeenLastCalledWith(
        gitSource('acme/uninstalled', 'a'),
        'install',
        uninstalledAction,
        undefined,
        'community:acme/uninstalled',
      )

      const sameCard = cardByTitle('acme/same-version')
      expect(sameCard.textContent).toContain('community.installed')
      expect(sameCard.textContent).toContain('1.2.0')
      expect(sameCard.querySelector('[data-testid="community-view"]')?.textContent).toBe(
        'community.installed',
      )
      await act(async () =>
        sameCard.querySelector<HTMLButtonElement>('[data-testid="community-view"]')!.click(),
      )
      await vi.waitFor(() => expect(details()).not.toBeNull())
      expect(details()?.textContent).toContain('community.installedVersion')
      expect(details()?.textContent).toContain('1.2.0')
      const sameAction = drawerActionButton()!
      expect(sameAction.textContent).toBe('community.installedCurrent')
      expect(sameAction.disabled).toBe(true)
      await act(async () => sameAction.click())
      expect(inspect).toHaveBeenCalledTimes(1)
      await closeDrawer()

      const updatableCard = cardByTitle('acme/updatable')
      expect(updatableCard.textContent).toContain('community.updateAvailable {"version":"v2.0.0"}')
      expect(updatableCard.querySelector('[data-testid="community-view"]')?.textContent).toBe(
        'community.update',
      )
      await act(async () =>
        updatableCard.querySelector<HTMLButtonElement>('[data-testid="community-view"]')!.click(),
      )
      await vi.waitFor(() => expect(details()).not.toBeNull())
      expect(details()?.textContent).toContain('community.installedVersion')
      expect(details()?.textContent).toContain('1.5.0')
      expect(drawerActionButton()?.textContent).toBe('community.checkUpdate')
      expect(drawerActionButton()?.disabled).toBe(false)
      await selectDrawerVersion('1.5.0')
      expect(drawerActionButton()?.textContent).toBe('community.installedCurrent')
      expect(drawerActionButton()?.disabled).toBe(true)
      await selectDrawerVersion('1.0.0')
      expect(drawerActionButton()?.textContent).toBe('community.check')
      expect(drawerActionButton()?.disabled).toBe(false)
      expect(fetcher).not.toHaveBeenCalled()
      expect(inspect).toHaveBeenCalledTimes(1)
      const downgradeAction = drawerActionButton()!
      await act(async () => downgradeAction.click())
      expect(inspect).toHaveBeenCalledTimes(2)
      expect(inspect).toHaveBeenLastCalledWith(
        gitSource('acme/updatable', 'e'),
        'update',
        downgradeAction,
        'acme/updatable',
        'community:acme/updatable',
      )
      await act(async () =>
        updatableCard.querySelector<HTMLButtonElement>('[data-testid="community-view"]')!.click(),
      )
      await vi.waitFor(() => expect(details()).not.toBeNull())
      await selectDrawerVersion('2.0.0')
      const upgradeAction = drawerActionButton()!
      expect(upgradeAction.textContent).toBe('community.checkUpdate')
      await act(async () => upgradeAction.click())
      expect(inspect).toHaveBeenCalledTimes(3)
      expect(inspect).toHaveBeenLastCalledWith(
        gitSource('acme/updatable', 'c'),
        'update',
        upgradeAction,
        'acme/updatable',
        'community:acme/updatable',
      )

      const newerCard = cardByTitle('acme/newer-local')
      expect(newerCard.textContent).toContain('community.installed')
      expect(newerCard.textContent).not.toContain('community.updateAvailable')
      expect(newerCard.textContent).not.toContain('community.updateIncompatible')
      expect(newerCard.querySelector('[data-testid="community-view"]')?.textContent).toBe(
        'community.installed',
      )

      const incompatCard = cardByTitle('acme/incompatible-update')
      expect(incompatCard.textContent).toContain('community.updateIncompatible')
      expect(incompatCard.textContent).not.toContain('community.updateAvailable')
      expect(incompatCard.querySelector('[data-testid="community-view"]')?.textContent).toBe('community.view')

      for (const [id, pinChar] of [
        ['acme/bundled-same-id', '3'],
        ['acme/local-file-same-id', '4'],
      ] as const) {
        const card = cardByTitle(id)
        expect(card.textContent).toContain('community.installed')
        expect(card.textContent).not.toContain('community.updateAvailable')
        expect(card.textContent).not.toContain('community.updateIncompatible')
        expect(card.querySelector('[data-testid="community-view"]')?.textContent).toBe('community.installed')
        await act(async () =>
          card.querySelector<HTMLButtonElement>('[data-testid="community-view"]')!.click(),
        )
        await vi.waitFor(() => expect(details()).not.toBeNull())
        expect(details()?.textContent).toContain('community.installedVersion')
        expect(details()?.textContent).toContain('1.0.0')
        const action = drawerActionButton()!
        expect(action.textContent).toBe('community.check')
        expect(action.disabled).toBe(false)
        await act(async () => action.click())
        expect(inspect).toHaveBeenLastCalledWith(
          gitSource(id, pinChar),
          'install',
          action,
          undefined,
          `community:${id}`,
        )
      }

      await act(async () => updatableCard.querySelector<HTMLButtonElement>('[data-market-pin]')!.click())
      const pinned = () => host.querySelector('[data-testid="market-pinned"]')
      await act(async () => pinned()?.querySelector<HTMLButtonElement>('[aria-expanded]')?.click())
      expect(pinned()?.querySelector('article')).toBeNull()
      const updates = host.querySelector<HTMLButtonElement>('[data-testid="market-updates"]')!
      await act(async () => updates.click())
      expect(host.querySelectorAll('[data-testid="community-card"]')).toHaveLength(1)
      expect(pinned()?.textContent).toContain('acme/updatable')
      expect(pinned()?.textContent).toContain('market.updateAvailable')
      expect(host.querySelector('.market-section:last-of-type h2 span')?.textContent).toBe('0')
      const collapse = pinned()?.querySelector<HTMLButtonElement>('[aria-expanded]')
      if (!collapse) throw new Error('Missing collapse control for filtered pins')
      await act(async () => collapse.click())
      expect(pinned()?.querySelector('article')).toBeNull()
      await act(async () => collapse.click())
      expect(host.querySelector('[data-testid="market-list"]')).toBeNull()
      expect(host.textContent).toContain('market.allPinned')
      await act(async () => pinned()?.querySelector<HTMLButtonElement>('[data-market-pin]')?.click())
      expect(pinned()).toBeNull()
      expect(host.querySelectorAll('[data-testid="market-list"] article')).toHaveLength(1)
      await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="market-undo"]')!.click())
      expect(pinned()?.textContent).toContain('acme/updatable')
      expect(host.querySelectorAll('[data-testid="community-card"]')).toHaveLength(1)
      await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="market-clear"]')?.click())
      expect(updates.getAttribute('aria-pressed')).toBe('false')
      expect(host.querySelector('[data-testid="market-list"]')).not.toBeNull()
      expect(fetcher).not.toHaveBeenCalled()
    } finally {
      flushSync(() => root.unmount())
      vi.unstubAllGlobals()
      fetcher.mockRestore()
    }
  })

  it('handles offline compatibility fallback, unpinned commits, and local source types', () => {
    const installedBase: PackageInstalledDescriptor = {
      id: 'acme/edge',
      version: '1.0.0',
      source: { type: 'git', ref: `git:https://github.com/acme/edge.git#${'1'.repeat(40)}` },
      integrity: `sha256-${'a'.repeat(64)}`,
      trusted: true,
      desired: 'enabled',
      actual: 'running',
      contributions: [],
      blockers: [],
    }
    const incompatibleRow = {
      id: 'acme/edge',
      name: 'acme/edge',
      fullName: 'acme/edge',
      description: 'Edge test',
      author: 'Acme',
      versions: [
        {
          version: '2.0.0',
          source: { type: 'git' as const, ref: `git:https://github.com/acme/edge.git#${'2'.repeat(40)}` },
          compatibility: { kind: 'incompatible' as const, range: '^9.0.0' },
        },
      ],
    }

    expect(
      resolveCommunityInstallState(incompatibleRow, installedBase, { compatibilityKnown: false }),
    ).toMatchObject({ kind: 'update-available', latestVersion: '2.0.0', incompatible: false })

    expect(
      resolveCommunityInstallState(
        {
          ...incompatibleRow,
          versions: [
            { version: '2.0.0', source: { type: 'git', ref: 'git:https://github.com/acme/edge.git#main' } },
          ],
        },
        installedBase,
      ),
    ).toMatchObject({ kind: 'up-to-date', latestVersion: '2.0.0' })

    expect(resolveCommunityInstallState({ ...incompatibleRow, versions: [] }, installedBase)).toMatchObject({
      kind: 'up-to-date',
      latestVersion: '1.0.0',
    })

    for (const type of ['local', 'workspace', 'path'] as const) {
      expect(
        resolveCommunityInstallState(incompatibleRow, {
          ...installedBase,
          source: { type, ref: `${type}:./edge` },
        }),
      ).toMatchObject({ kind: 'managed-elsewhere' })
    }
  })

  it('shows and runs manual community refresh with non-destructive progress, updates, and retryable errors', async () => {
    const pin = (ch: string) => ch.repeat(40)
    const gitSource = (repo: string, ch: string) => ({
      type: 'git' as const,
      ref: `git:https://github.com/${repo}.git#${pin(ch)}`,
    })
    const installed: PackageInstalledDescriptor[] = [
      {
        id: 'acme/existing',
        version: '1.0.0',
        source: gitSource('acme/existing', '1'),
        integrity: `sha256-${'a'.repeat(64)}`,
        trusted: true,
        desired: 'enabled',
        actual: 'running',
        contributions: [],
        blockers: [],
      },
    ]
    const catalog = ['2.0.0', '1.0.0'].map(
      (version): PackageCatalogDescriptor => ({
        id: 'acme/catalog-plugin',
        version,
        source: gitSource('acme/catalog-plugin', version === '2.0.0' ? '4' : '5'),
        integrity: `sha256-${'b'.repeat(64)}`,
        license: 'MIT',
        contributions: [],
        compatibility: 'supported',
        sourceId: 'fixture',
        retrievedAt: '2026-12-23T00:00:00.000Z',
      }),
    )
    const initialSnapshot: NonNullable<PackageCatalogPage['communityIndex']> = {
      state: 'ready',
      error: null,
      totalReported: 1,
      lastSuccessAt: '2026-12-23T00:00:00.000Z',
      nextAttemptAt: null,
      items: [
        {
          id: 'acme/existing',
          name: 'acme/existing',
          fullName: 'acme/existing',
          description: 'Existing plugin',
          author: 'Acme',
          versions: [
            {
              version: '1.0.0',
              source: gitSource('acme/existing', '1'),
              compatibility: { kind: 'declared-compatible', range: '>=1.0.0' },
            },
          ],
        },
      ],
    }
    const updatedSnapshot: NonNullable<PackageCatalogPage['communityIndex']> = {
      ...initialSnapshot,
      totalReported: 2,
      lastSuccessAt: '2026-12-23T00:01:00.000Z',
      items: [
        {
          id: 'acme/existing',
          name: 'acme/existing',
          fullName: 'AgnesAI-Labs/agh-plugins',
          description: 'Existing plugin',
          author: 'Acme',
          versions: [
            {
              version: '2.0.0',
              source: gitSource('AgnesAI-Labs/agh-plugins', '2'),
              compatibility: { kind: 'declared-compatible', range: '>=1.0.0' },
            },
            {
              version: '1.0.0',
              source: gitSource('AgnesAI-Labs/agh-plugins', '1'),
              compatibility: { kind: 'declared-compatible', range: '>=1.0.0' },
            },
          ],
        },
        {
          id: 'acme/brand-new',
          name: 'acme/brand-new',
          fullName: 'acme/brand-new',
          description: 'Newly listed plugin',
          author: 'Acme',
          versions: [
            {
              version: '1.0.0',
              source: gitSource('acme/brand-new', '3'),
              compatibility: { kind: 'declared-compatible', range: '>=1.0.0' },
            },
          ],
        },
      ],
    }

    const t = (key: string, vars?: Readonly<Record<string, string | number>>) =>
      vars ? `${key} ${JSON.stringify(vars)}` : key

    const makeView = (overrides: {
      features?: readonly string[]
      canRead?: boolean
      snapshot?: NonNullable<PackageCatalogPage['communityIndex']>
      communityRefresh?: PluginView['state']['communityRefresh']
      refreshCommunityIndex?: () => Promise<void>
    }): PluginView =>
      ({
        state: {
          context: {
            profile: 'local-dev',
            clientId: 'web',
            permissions: overrides.canRead === false ? [] : ['packages.read'],
            features: overrides.features ?? [
              'packages.community-discovery.v3',
              ADMIN_FEATURES.communityRefresh,
            ],
            readOnly: false,
          },
          community: overrides.snapshot ?? initialSnapshot,
          communityVersion: 3,
          communityRefresh: overrides.communityRefresh,
          catalog: [],
          installed,
          loading: false,
        },
        api: { catalog: vi.fn(async () => ({ items: [], nextCursor: null, community: initialSnapshot })) },
        refreshCommunity: vi.fn(async () => {}),
        refreshCommunityIndex: overrides.refreshCommunityIndex ?? vi.fn(async () => {}),
        tab: 'discover',
        query: '',
        queryRaw: '',
        kind: '',
        t,
        purposeText: t,
        render: () => {},
        can: (permission: string) => overrides.canRead !== false && permission === 'packages.read',
        canEffect: () => true,
        inspecting: () => false,
        inspectFailure: () => undefined,
        primaryAction: () => ({ disabled: false, run: () => undefined }),
        loadCatalog: vi.fn(async () => {}),
        inspect: vi.fn(),
      }) as unknown as PluginView

    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    try {
      flushSync(() =>
        root.render(
          createElement(MarketTab, { view: makeView({ features: ['packages.community-discovery.v3'] }), t }),
        ),
      )
      expect(host.querySelector('[data-testid="market-refresh"]')).toBeNull()

      flushSync(() => root.render(createElement(MarketTab, { view: makeView({ canRead: false }), t })))
      expect(host.querySelector('[data-testid="market-refresh"]')).toBeNull()

      flushSync(() =>
        root.render(
          createElement(MarketTab, {
            view: makeView({ snapshot: { ...initialSnapshot, state: 'disabled' } }),
            t,
          }),
        ),
      )
      expect(host.querySelector('[data-testid="market-refresh"]')).toBeNull()

      flushSync(() =>
        root.render(
          createElement(MarketTab, {
            view: makeView({ snapshot: { ...initialSnapshot, state: 'syncing' } }),
            t,
          }),
        ),
      )
      expect(host.querySelector<HTMLButtonElement>('[data-testid="market-refresh"]')?.disabled).toBe(true)

      const context: AdminContext = {
        profile: 'local-dev',
        clientId: 'web',
        permissions: ['packages.read'],
        features: [
          'packages.community-discovery.v2',
          'packages.community-discovery.v3',
          ADMIN_FEATURES.communityRefresh,
        ],
        readOnly: false,
      }
      const dialogs = ['plugin-detail', 'source-dialog', 'plugin-confirm'].map((id) => {
        const dialog = document.createElement('dialog')
        dialog.id = id
        document.body.append(dialog)
        return dialog
      })
      let resolveRefresh: ((response: Response) => void) | undefined
      let refreshAttempt = 0
      const refreshCalls: string[] = []
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = String(input)
        if (url.endsWith('/overview')) return Response.json({ context, inventory: { packages: installed } })
        if (url.endsWith('/surface-links')) return Response.json({ surfaces: [] })
        if (url.endsWith('/tree/list')) return Response.json({ nodes: [] })
        if (url.endsWith('/catalog/list'))
          return Response.json({ items: catalog, nextCursor: null, communityIndex: initialSnapshot })
        if (url.endsWith('/catalog/refresh')) {
          refreshCalls.push(url)
          refreshAttempt++
          if (refreshAttempt === 1) {
            return await new Promise<Response>((resolve) => {
              resolveRefresh = resolve
            })
          }
          if (refreshAttempt === 2) {
            return Response.json(
              { error: { code: 'ADMIN_UNAVAILABLE', message: 'Backend down' } },
              { status: 503 },
            )
          }
          if (refreshAttempt === 3) {
            return Response.json({
              items: [],
              nextCursor: null,
              communityIndex: { ...updatedSnapshot, state: 'failed', error: 'rate-limit' },
            })
          }
          return Response.json({ items: [], nextCursor: null, communityIndex: updatedSnapshot })
        }
        return Response.json({}, { status: 404 })
      })
      let currentView: PluginAdminViewContext | undefined
      const surfaceHost = document.body.appendChild(document.createElement('div'))
      const controller = mountPluginAdmin({
        surface: {
          host: surfaceHost,
          render(next) {
            currentView = next
            root.render(createElement(MarketTab, { view: next, t }))
            return null
          },
        },
      })
      try {
        await vi.waitFor(() => expect(currentView?.state.context?.profile).toBe('local-dev'))
        await act(async () => {
          await currentView!.selectTab('discover')
        })
        await vi.waitFor(() => {
          expect(host.querySelectorAll('[data-testid="community-card"]')).toHaveLength(1)
          expect(host.querySelector('[data-testid="market-refresh"]')).not.toBeNull()
        })

        const selectedVersion = () =>
          host.querySelector('[data-testid="market-card"]')?.getAttribute('data-plugin-version')
        expect(selectedVersion()).toBe('2.0.0')
        await choosePluginOption(host.querySelector('[data-testid="plugin-version-picker"]'), 'v1.0.0')
        expect(selectedVersion()).toBe('1.0.0')

        const pinnedCard = () => host.querySelector('[data-testid="market-pinned"] article')
        await act(async () =>
          host.querySelector<HTMLButtonElement>('[data-testid="community-card"] [data-market-pin]')?.click(),
        )
        expect(pinnedCard()?.textContent).toContain('acme/existing')
        const refreshBtn = () => host.querySelector<HTMLButtonElement>('[data-testid="market-refresh"]')!
        expect(refreshBtn().classList.contains('plugin-market-refresh')).toBe(true)
        const refreshSvg = refreshBtn().querySelector('svg')
        const searchSvg = host.querySelector('.agh-search-bar-field > svg')
        expect(refreshSvg?.getAttribute('width')).toBe('16')
        expect(refreshSvg?.getAttribute('height')).toBe('16')
        expect(refreshSvg?.getAttribute('width')).toBe(searchSvg?.getAttribute('width'))
        await act(async () => {
          refreshBtn().click()
        })
        await vi.waitFor(() => expect(refreshBtn().disabled).toBe(true))
        expect(refreshCalls).toEqual(['/admin/plugins/api/catalog/refresh'])
        expect(host.querySelectorAll('[data-testid="community-card"]')).toHaveLength(1)
        expect(host.textContent).toContain('acme/existing')
        expect(selectedVersion()).toBe('1.0.0')

        await act(async () => {
          resolveRefresh?.(Response.json({ items: [], nextCursor: null, communityIndex: updatedSnapshot }))
        })
        await vi.waitFor(() => {
          expect(refreshBtn().disabled).toBe(false)
          expect(host.querySelectorAll('[data-testid="community-card"]')).toHaveLength(2)
        })
        expect(host.textContent).toContain('acme/brand-new')
        expect(pinnedCard()?.textContent).toContain('market.updateAvailable · v2.0.0')
        expect(host.querySelector('[data-testid="market-refresh-error"]')).toBeNull()
        expect(selectedVersion()).toBe('1.0.0')

        await act(async () => {
          refreshBtn().click()
        })
        await vi.waitFor(() =>
          expect(host.querySelector('[data-testid="market-refresh-error"]')).not.toBeNull(),
        )
        expect(host.querySelector('[data-testid="market-refresh-error"]')?.textContent).toContain(
          'community.loadFailed',
        )
        expect(host.querySelectorAll('[data-testid="community-card"]')).toHaveLength(2)
        expect(selectedVersion()).toBe('1.0.0')

        expect(pinnedCard()?.textContent).toContain('acme/existing')
        const retryBtn = () => host.querySelector<HTMLButtonElement>('[data-testid="market-refresh-retry"]')!
        await act(async () => {
          retryBtn().click()
        })
        await vi.waitFor(() =>
          expect(host.querySelector('[data-testid="market-refresh-error"]')?.textContent).toContain(
            'community.error.rate-limit',
          ),
        )
        expect(host.querySelectorAll('[data-testid="community-card"]')).toHaveLength(2)

        await act(async () => {
          retryBtn().click()
        })
        await vi.waitFor(() => expect(host.querySelector('[data-testid="market-refresh-error"]')).toBeNull())
        expect(refreshCalls).toHaveLength(4)
        expect(host.querySelectorAll('[data-testid="community-card"]')).toHaveLength(2)
        expect(selectedVersion()).toBe('1.0.0')
      } finally {
        controller.dispose()
        surfaceHost.remove()
        for (const dialog of dialogs) dialog.remove()
        fetchMock.mockRestore()
      }
    } finally {
      flushSync(() => root.unmount())
      host.remove()
    }
  })
})

it('reports revocation only after a fresh Desktop snapshot drops the grant', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const view = {
    state: { inventoryAuthoritative: true },
    can: () => true,
    canEffect: () => true,
  } as unknown as PluginView
  let revoked = false
  let stale = true
  const settings = vi.fn(async (action: string, value?: string) => {
    if (action === 'revoke' && value === 'opaque-ref' && !stale) revoked = true
    return {
      enabled: true,
      requested: true,
      installed: true,
      helper: true,
      ready: true,
      available: true,
      mode: 'step',
      permissions: { accessibility: true, screenRecording: true },
      history: revoked ? [] : [{ id: 'opaque-ref', until: Date.now() + 3600000 }],
      grants: [{ id: 'saved-ref', name: 'Editor', bundle: 'org.editor' }],
    }
  })
  Object.defineProperty(window, 'aghComputerUse', { configurable: true, value: { settings } })
  try {
    await act(async () =>
      root.render(
        createElement(
          PushStack,
          { rootTitle: 'Plugins' },
          createElement(ComputerRow, { view }),
          createElement(ComputerPage, { view }),
        ),
      ),
    )
    await act(async () => host.querySelector<HTMLButtonElement>('.plugin-details-button')?.click())
    const panel = host.querySelector('[data-testid=computer-control-settings]')
    if (!panel) throw Error('Missing desktop settings')
    const button = () =>
      panel.querySelector<HTMLButtonElement>(
        'button[aria-label^="Revoke history"],button[aria-label^="撤销图证"]',
      )
    expect(panel.textContent).not.toContain('opaque-ref')
    await act(async () => button()?.click())
    expect(settings).toHaveBeenCalledWith('revoke', 'opaque-ref')
    expect(panel.textContent).toMatch(/撤销结果未确认|Revocation unconfirmed/)
    expect(button()?.disabled).toBe(true)
    stale = false
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
    })
    await act(async () => button()?.click())
    expect(button()).toBeNull()
    expect(panel.textContent).toMatch(/该许可已撤销|Permission revoked/)
    expect(panel.textContent).toContain('Editor')
  } finally {
    await act(async () => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
    Reflect.deleteProperty(window, 'aghComputerUse')
  }
})
