import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bundleRequiredMcp } from '@agnes/package-manager'
import { type PackageInstalledDescriptor, validatePackageAdminData } from '@agnes/protocol'
import { describe, expect, it, vi } from 'vitest'
import { createPackageAdminService } from '../src/packages/handler.js'
import {
  type McpFacts,
  missingMcp,
  readMcpFacts,
  withMcpRequirements,
} from '../src/packages/mcp-requirements.js'
import { FilePackageOperationStore } from '../src/packages/operations.js'
import { projectPluginPrimaryStatus } from '../src/packages/primary-status.js'

const WORKFLOW = '@fixture/career#workflow'
const installed: PackageInstalledDescriptor = {
  id: '@fixture/career',
  version: '1.0.0',
  integrity: `sha256-${'a'.repeat(64)}`,
  source: { type: 'file', ref: 'file:./career' },
  trusted: true,
  desired: 'enabled',
  actual: 'running',
  blockers: [],
  contributions: [],
  presentation: {
    rows: [],
    requiredMcp: [
      { id: 'career-map', bundles: [WORKFLOW] },
      { id: 'jobs', bundles: [WORKFLOW, '@fixture/career#review'] },
    ],
  },
}

const facts = (configured: ReadonlySet<string> | undefined, more: Partial<McpFacts> = {}): McpFacts => ({
  configured,
  packages: new Set([installed.id]),
  suppliers: new Set(),
  ...more,
})
const statusWith = (
  configured: ReadonlySet<string> | undefined,
  patch: Partial<PackageInstalledDescriptor> = {},
) => {
  const item = withMcpRequirements({ ...installed, ...patch }, facts(configured), undefined)
  const primaryStatus = projectPluginPrimaryStatus(item)
  expect(validatePackageAdminData('PackageInstalledDescriptor', { ...item, primaryStatus }).ok).toBe(true)
  return { item, primaryStatus }
}

describe('plugins whose bundles need MCP connections', () => {
  it('needs setup, naming the missing ids in both languages, while a required connection is missing', () => {
    const { item, primaryStatus } = statusWith(new Set(['jobs']))
    expect(item.mcpRequirements).toEqual([
      { id: 'career-map', bundles: [WORKFLOW], configured: false },
      { id: 'jobs', bundles: [WORKFLOW, '@fixture/career#review'], configured: true },
    ])
    // Ready, so its agents stay listed and launchable; the reason says what to set up.
    expect(primaryStatus).toMatchObject({
      state: 'ready',
      reasonCode: 'mcp-required',
      nextAction: 'configure-mcp',
    })
    expect(primaryStatus.reason.en).toContain('career-map')
    expect(primaryStatus.reason.en).toContain('Plugins → Connections (MCP)')
    expect(primaryStatus.reason.en).not.toContain('jobs')
    expect(primaryStatus.reason['zh-CN']).toBe(
      '需要配置：请在「插件 → 连接（MCP）」中配置、信任并启用 MCP 连接 career-map。',
    )
  })

  it('flips to ready when the connection is enabled and back when it is disabled', () => {
    expect(statusWith(new Set()).primaryStatus.reasonCode).toBe('mcp-required')
    expect(statusWith(new Set(['career-map', 'jobs'])).primaryStatus).toMatchObject({
      state: 'ready',
      reasonCode: 'ready',
    })
    expect(statusWith(new Set(['jobs'])).primaryStatus.reasonCode).toBe('mcp-required')
  })

  it('leaves trust, disabled, failure and not-yet-running states first, and claims nothing when unknown', () => {
    const none = new Set<string>()
    expect(statusWith(none, { trusted: false }).primaryStatus.reasonCode).toBe('trust-required')
    expect(statusWith(none, { desired: 'installed-disabled' }).primaryStatus.reasonCode).toBe('disabled')
    expect(statusWith(none, { actual: 'failed' }).primaryStatus.reasonCode).toBe('activation-failed')
    expect(statusWith(none, { actual: 'starting' }).primaryStatus.reasonCode).toBe('starting')
    const unknown = statusWith(undefined)
    expect(unknown.item.mcpRequirements).toBeUndefined()
    expect(unknown.primaryStatus.reasonCode).toBe('ready')
  })

  it('needs setup while idle until a session needs it, and says existing sessions keep their versions', () => {
    const none = new Set<string>()
    // A lazily started package is not running until a session needs it: its state stays, the reason says what to set up.
    expect(statusWith(none, { actual: 'not-running' }).primaryStatus).toMatchObject({
      state: 'blocked',
      reasonCode: 'mcp-required',
      nextAction: 'configure-mcp',
    })
    expect(
      statusWith(new Set(['career-map', 'jobs']), { actual: 'not-running' }).primaryStatus.reasonCode,
    ).toBe('not-running')
    const draining = statusWith(none, { draining: true }).primaryStatus
    expect(draining).toMatchObject({ state: 'ready', reasonCode: 'mcp-required' })
    expect(draining.reason.en).toContain('Existing sessions keep their versions.')
    expect(draining.reason['zh-CN']).toContain('已有会话继续保留各自版本。')
    expect(statusWith(new Set(['career-map', 'jobs']), { draining: true }).primaryStatus.reasonCode).toBe(
      'ready-with-history',
    )
  })

  it('does not require an id that names an installed package', () => {
    const named = {
      ...installed,
      presentation: {
        rows: [],
        requiredMcp: [
          { id: 'crm-tools', bundles: [WORKFLOW] },
          { id: 'career-map', bundles: [WORKFLOW] },
        ],
      },
    }
    // `profile.mcp: ['crm-tools']` keeps the crm-tools package's MCP tools; it is no connection.
    const item = withMcpRequirements(named, facts(new Set(), { packages: new Set(['crm-tools']) }), undefined)
    expect(item.presentation?.requiredMcp).toEqual([{ id: 'career-map', bundles: [WORKFLOW] }])
    expect(missingMcp(item)).toEqual(['career-map'])
  })

  it('leaves the ids to an MCP supplier only when the package depends on it and it is trusted and enabled', async () => {
    const reader = async () => new Set<string>()
    const requiring = { id: installed.id, trusted: true, enabled: true, presentation: installed.presentation }
    const supplier = (more: { trusted?: boolean; enabled?: boolean } = {}) => ({
      id: '@acme/mcp-supplier',
      trusted: true,
      enabled: true,
      presentation: { rows: [], includes: { provides: ['mcp' as const], counts: {} } },
      ...more,
    })
    const read = async (rows: Parameters<typeof readMcpFacts>[2], dependencies?: Record<string, string>) =>
      missingMcp(withMcpRequirements(installed, await readMcpFacts(reader, 'local-dev', rows), dependencies))
    // An unrelated supplier changes nothing: both gates still name the ids.
    expect(await read([requiring, supplier()])).toEqual(['career-map', 'jobs'])
    expect(await read([requiring, supplier()], { '@acme/other': '^1.0.0' })).toEqual(['career-map', 'jobs'])
    // A declared dependency on a trusted, enabled supplier: it may provide any id, so none is enforced.
    const supplied = withMcpRequirements(
      installed,
      await readMcpFacts(reader, 'local-dev', [requiring, supplier()]),
      { '@acme/mcp-supplier': '^1.0.0' },
    )
    expect(supplied.presentation).not.toHaveProperty('requiredMcp')
    expect(supplied).not.toHaveProperty('mcpRequirements')
    expect(projectPluginPrimaryStatus(supplied).reasonCode).toBe('ready')
    // An untrusted or disabled supplier supplies nothing: the ids are enforced.
    const dependency = { '@acme/mcp-supplier': '^1.0.0' }
    expect(await read([requiring, supplier({ trusted: false })], dependency)).toEqual(['career-map', 'jobs'])
    expect(await read([requiring, supplier({ enabled: false })], dependency)).toEqual(['career-map', 'jobs'])
  })

  it('shows needs setup only for what an agent launch requires', () => {
    const requiredMcp = bundleRequiredMcp(installed.id, {
      // A base bundle no launch checks: its list is no requirement.
      base: { profile: { mcp: ['career-map'] } },
      workflow: {
        extends: [`${installed.id}#base`],
        profile: { mcp: ['jobs'] },
        launch: { preset: 'standard' },
      },
    })
    const presentation = { rows: [], requiredMcp }
    const item = withMcpRequirements({ ...installed, presentation }, facts(new Set(['jobs'])), undefined)
    expect(item.mcpRequirements).toEqual([{ id: 'jobs', bundles: [WORKFLOW], configured: true }])
    expect(projectPluginPrimaryStatus(item).reasonCode).toBe('ready')
  })

  it('names only the ids one agent bundle needs', () => {
    const { item } = statusWith(new Set())
    expect(missingMcp(item, WORKFLOW)).toEqual(['career-map', 'jobs'])
    expect(missingMcp(item, '@fixture/career#review')).toEqual(['jobs'])
    expect(missingMcp(item, '@fixture/career#other')).toEqual([])
  })

  it('keeps a reason for many long ids within its limit', () => {
    const ids = Array.from({ length: 8 }, (_, index) => `${'x'.repeat(100)}-${index}`)
    const requiredMcp = ids.map((id) => ({ id, bundles: [WORKFLOW] }))
    const { primaryStatus } = statusWith(new Set(), { presentation: { rows: [], requiredMcp } })
    expect(primaryStatus.reason.en.length).toBeLessThanOrEqual(256)
    expect(primaryStatus.reason['zh-CN'].length).toBeLessThanOrEqual(256)
  })

  it('reads the connections only when a package requires one, and a failed read is unknown', async () => {
    const reader = vi.fn(async () => new Set(['career-map']))
    const row = (presentation: PackageInstalledDescriptor['presentation'], more = {}) => ({
      id: '@fixture/career',
      enabled: true,
      presentation,
      ...more,
    })
    expect((await readMcpFacts(reader, 'local-dev', [row({ rows: [] })])).configured).toBeUndefined()
    expect(reader).not.toHaveBeenCalled()
    const read = await readMcpFacts(reader, 'local-dev', [row(installed.presentation)])
    expect(read).toEqual({
      configured: new Set(['career-map']),
      packages: new Set(['@fixture/career']),
      suppliers: new Set(),
    })
    expect(reader).toHaveBeenCalledWith('local-dev')
    // A previewed package's requirements are read too, before it is installed.
    expect((await readMcpFacts(reader, 'local-dev', [], [installed.presentation])).configured).toEqual(
      new Set(['career-map']),
    )
    const failing = vi.fn(async () => {
      throw new Error('store unavailable')
    })
    expect(
      (await readMcpFacts(failing, 'local-dev', [row(installed.presentation)])).configured,
    ).toBeUndefined()
    expect(
      (await readMcpFacts(undefined, 'local-dev', [row(installed.presentation)])).configured,
    ).toBeUndefined()
  })
})

describe('packages.list with MCP requirements', () => {
  it('shows needs setup until the connection is enabled, then ready, then needs setup again', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agnes-mcp-requirements-'))
    const row = {
      id: installed.id,
      trusted: true,
      enabled: true,
      blockers: [],
      contributions: [],
      capabilityHash: 'c'.repeat(64),
      presentation: { rows: [], requiredMcp: [{ id: 'career-map', bundles: [WORKFLOW] }] },
      entry: { version: '1.0.0', source: installed.source, integrity: installed.integrity, trust: 'trusted' },
    }
    const manager = new Proxy({ inventory: async () => ({ packages: [row] }) } as Record<string, unknown>, {
      get: (target, key) => target[key as string] ?? (async () => undefined),
    })
    let enabled = new Set<string>()
    const admin = createPackageAdminService({
      manager: manager as never,
      profileDirectory: async () => root,
      operations: new FilePackageOperationStore(join(root, 'operations')),
      activation: { actual: async () => 'running', reconcile: async () => ({ actual: 'running' }) },
      configuredMcp: async () => enabled,
    })
    const status = async () => {
      const listed = (await admin.call(
        '_agnes/v1/packages.list',
        { profile: 'local-dev' },
        { audience: 'admin', principalId: 'p', clientId: 'c', permissions: ['packages.read'] },
      )) as { packages: PackageInstalledDescriptor[] }
      const item = listed.packages[0]
      return [
        item?.primaryStatus?.state,
        item?.primaryStatus?.reasonCode,
        item?.mcpRequirements?.[0]?.configured,
      ]
    }
    try {
      expect(await status()).toEqual(['ready', 'mcp-required', false])
      enabled = new Set(['career-map'])
      expect(await status()).toEqual(['ready', 'ready', true])
      enabled = new Set()
      expect(await status()).toEqual(['ready', 'mcp-required', false])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('an operator who replaced an agent preset MCP list', () => {
  const name = '@fixture/career'
  const agnes = {
    bundles: {
      base: { profile: { mcp: ['career-map'] } },
      // career-map comes from the launch preset: the admin layer may replace it.
      workflow: {
        presets: { hire: { name: 'hire', bundles: [`${name}#base`] } },
        launch: { preset: 'hire' },
      },
      // jobs is the agent bundle's own list, written after the admin layer.
      review: { profile: { mcp: ['jobs'] }, launch: { preset: 'standard' } },
    },
  }

  it('no longer requires the connections the admin layer dropped, nor adds the ones it chose', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agnes-mcp-admin-layer-'))
    const directory = join(root, 'career')
    await mkdir(directory)
    await writeFile(join(directory, 'package.json'), JSON.stringify({ name, version: '1.0.0', agnes }))
    const row = {
      id: name,
      trusted: true,
      enabled: true,
      blockers: [],
      contributions: [],
      directory,
      capabilityHash: 'c'.repeat(64),
      presentation: { rows: [], requiredMcp: bundleRequiredMcp(name, agnes.bundles) },
      entry: { version: '1.0.0', source: installed.source, integrity: installed.integrity, trust: 'trusted' },
    }
    const manager = new Proxy({ inventory: async () => ({ packages: [row] }) } as Record<string, unknown>, {
      get: (target, key) => target[key as string] ?? (async () => undefined),
    })
    let admin: readonly unknown[] | undefined
    const service = createPackageAdminService({
      manager: manager as never,
      profileDirectory: async () => root,
      operations: new FilePackageOperationStore(join(root, 'operations')),
      activation: { actual: async () => 'running', reconcile: async () => ({ actual: 'running' }) },
      configuredMcp: async () => new Set(),
      adminMcp: (profile) => (profile === 'local-dev' ? admin : undefined),
    })
    const listed = async () => {
      const result = (await service.call(
        '_agnes/v1/packages.list',
        { profile: 'local-dev' },
        { audience: 'admin', principalId: 'p', clientId: 'c', permissions: ['packages.read'] },
      )) as { packages: PackageInstalledDescriptor[] }
      const item = result.packages[0]
      if (!item) throw new Error('package missing')
      return {
        workflow: missingMcp(item, `${name}#workflow`),
        review: missingMcp(item, `${name}#review`),
        reason: item.primaryStatus?.reasonCode,
      }
    }
    try {
      // Without an admin list, the package's own reading stands.
      expect(await listed()).toEqual({ workflow: ['career-map'], review: ['jobs'], reason: 'mcp-required' })
      // The operator replaced the preset's list with none: the workflow agent launches.
      admin = []
      expect(await listed()).toEqual({ workflow: [], review: ['jobs'], reason: 'mcp-required' })
      // A list naming another connection is the operator's choice, not this package's requirement.
      admin = ['github']
      expect(await listed()).toEqual({ workflow: [], review: ['jobs'], reason: 'mcp-required' })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
