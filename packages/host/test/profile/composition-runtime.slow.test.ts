import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ScriptedProvider } from '@agnes/ai/testkit'
import { bindMcpResourceServer, type McpConnection, mcpPublicToolName, skillResourceIdAt } from '@agnes/base'
import { ToolRegistry } from '@agnes/core'
import type { ToolContext } from '@agnes/extension-api'
import { compactionKind, loopKind } from '@agnes/extension-api'
import { parsePackageBundles } from '@agnes/host-common/profile/composition'
import type { ResolvedProfile, RouteDecl } from '@agnes/host-common/profile/types'
import { createLoader } from '@agnes/host-extensions/ext-host/loader'
import type { SkillRuntimeInput } from '@agnes/host-extensions/resources/skills'
import { createConfigurationService } from '@agnes/host-infrastructure/configuration'
import {
  CompositionSessionStore,
  readLiveCompositionSessions,
} from '@agnes/host-providers/profile/composition-state'
import { buildCompleteRuntimeTarget } from '@agnes/host-providers/runtime-target-builder'
import {
  capabilityHash,
  emptyLock,
  hashDirectory,
  RuntimeGenerationSnapshotStore,
  type RuntimePluginSnapshot,
  writeLock,
} from '@agnes/package-manager'
import { defineTool } from '@agnes/plugin-runtime'
import { createPluginRow, normalizePluginExport } from '@agnes/plugin-runtime/host'
import {
  type ApplicationPreview,
  jcs,
  RuntimeSecurityStatus,
  SessionCapabilitySet,
  validateAgainst,
} from '@agnes/protocol'
import { createSkillCandidateRegistry, createSkillCordisService } from '@agnes/resource-control-runtime'
import { nativeRealpathSync } from '@agnes/system-node/realpath'
import { Type } from '@sinclair/typebox'
import { expect, it, vi } from 'vitest'
import { assertHostPublication } from '../../src/runtime/lifecycle/host-facade.js'
import {
  compositionModuleAllowed,
  compositionSkillOwners,
  compositionSkills,
  compositionSurfaceAllowed,
  compositionToolGroups,
  compositionTools,
} from '../../src/runtime/profile/composition-visibility.js'
import {
  capabilityToolCatalog,
  resolveSessionCapabilities,
} from '../../src/runtime/profile/session-capabilities.js'
import { describeCapabilitySession } from '../../src/runtime/profile/session-capability-view.js'
import { createTestHost, type TestHostOptions } from '../../testkit/index.js'
import {
  pluginHost,
  pluginRow,
  pluginSourceWith,
  scratch,
  targetOf,
} from '../assemble/plugin-extension-fixture.js'

vi.mock('@agnes/host-infrastructure/adapters/process-identity-default', () => ({
  defaultProcessIdentity: async () => ({ state: 'alive', startId: 'composition-test-worker' }),
}))
// Pass-through observers: which sessions the live status describes (failing for chosen keys), and a
// writer that can fail once.
const failingDescriptions = vi.hoisted(() => new Set<string>())
vi.mock('../../src/runtime/profile/session-capability-view.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/runtime/profile/session-capability-view.js')>()
  return {
    ...actual,
    describeCapabilitySession: vi.fn((...args: Parameters<typeof actual.describeCapabilitySession>) => {
      if (failingDescriptions.has(args[1].key)) throw new Error('describe failed')
      return actual.describeCapabilitySession(...args)
    }),
  }
})
const liveWrites = vi.hoisted(() => ({ failures: 0 }))
vi.mock('@agnes/host-providers/profile/composition-state', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agnes/host-providers/profile/composition-state')>()
  return {
    ...actual,
    createLiveCompositionWriter: async (profileDir: string) => {
      const writer = await actual.createLiveCompositionWriter(profileDir)
      return {
        ...writer,
        writeFragments(fragments: readonly string[]) {
          if (liveWrites.failures > 0) {
            liveWrites.failures--
            throw new Error('live status disk full')
          }
          writer.writeFragments(fragments)
        },
      }
    },
  }
})

// Integration cases assemble and reopen several real composition Hosts. Their per-case budgets
// include Windows filesystem work; product startup, drain and recovery deadlines remain unchanged.

it('keeps a runtime Skill out of a session that disables its owning package', async () => {
  const vendor = 'acme/runtime-skill'
  const source = pluginSourceWith(
    [
      {
        exportName: 'plugin',
        rowId: 'ext:acme/runtime-skill',
        body: "ctx.skills.register({name:'runtime-review',description:'runtime review',body:'Enabled package instructions'})",
      },
    ],
    { vendor },
  )
  const manifestPath = join(source.snapshot.directory, 'package.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  manifest.agnes.plugins[0].inject.push('skills')
  writeFileSync(manifestPath, JSON.stringify(manifest))
  const entryPath = join(source.snapshot.directory, 'index.js')
  writeFileSync(
    entryPath,
    readFileSync(entryPath, 'utf8').replace(
      "inject: ['hooks', 'eventLog', 'self', 'tools']",
      "inject: ['hooks', 'eventLog', 'self', 'tools', 'skills']",
    ),
  )
  const installed = {
    ...source,
    snapshot: {
      ...source.snapshot,
      treeIntegrity: hashDirectory(source.snapshot.directory, { exclude: [] }),
    },
  }
  const registry = createSkillCandidateRegistry({ barrier: { quiesce: async (_id, publish) => publish({}) } })
  const fixture = await pluginHost(installed, {
    skillResources: registry.snapshot(),
    skillContribution: createSkillCordisService(registry),
    allowed: ['standard', 'without-runtime'],
    presets: {
      'without-runtime': {
        name: 'without-runtime',
        extends: 'standard',
        composition: { packages: [{ id: vendor, source: 'fixture', enabled: false }] },
      },
    },
  })
  try {
    const row = createPluginRow({
      ...pluginRow('ext:acme/runtime-skill', 'plugin', false, { vendor }),
      snapshotDigest: source.snapshot.integrity,
      exportName: 'plugin',
      inject: ['hooks', 'eventLog', 'self', 'tools', 'skills'],
    })
    expect(await fixture.host.applyRuntimeTarget(targetOf([row]))).toMatchObject({ ok: true })
    const enabled = await fixture.host.createSession({ key: 'skill-enabled', cwd: fixture.dataDir })
    const disabled = await fixture.host.createSession({
      key: 'skill-disabled',
      cwd: fixture.dataDir,
      preset: 'without-runtime',
    })
    const read = async (session: typeof enabled) => {
      const tool = session.currentTools().resolve('skill_read')
      if (!tool) throw new Error('missing Skill read tool')
      return tool.execute({ name: 'runtime-review' }, {
        session: { key: session.key, lane: session.lane, workspaceRoot: session.workspaceRoot },
        signal: new AbortController().signal,
      } as ToolContext)
    }
    expect(await read(enabled)).not.toMatchObject({ isError: true })
    expect(await read(disabled)).toMatchObject({ isError: true })
    expect(fixture.host.runtimeSkillCandidates?.()).toMatchObject([
      { name: 'runtime-review', body: 'Enabled package instructions' },
    ])
    await enabled.close()
    await disabled.close()
  } finally {
    await fixture.host.close()
  }
}, 60_000) // Builds three isolated compositions; measures real Windows assembly, not a timer mock.

function bundleFixture() {
  const ids = ['acme/a', 'acme/b', 'acme/general']
  const sources = ids.map((vendor, index) => {
    const source = pluginSourceWith(
      [
        {
          exportName: 'plugin',
          rowId: 'ext:' + vendor,
          body: `ctx.tools.register(tool('fixture_${index}'))
${
  index === 0
    ? `ctx.providers.registerHost(loopKind, 'acme/a', {
  id: 'fixture.business', version: '1.0.0', capabilities: [],
  codec: { version: 1, encode: (state) => ({ codecVersion: 1, state }), decode: (checkpoint) => checkpoint.state },
  create: () => ({ step: async () => ({ outcome: 'idle' }), cancel() {}, dispose() {}, checkpoint: () => ({ codecVersion: 1, state: null }) }),
  resume: () => ({ step: async () => ({ outcome: 'idle' }), cancel() {}, dispose() {}, checkpoint: () => ({ codecVersion: 1, state: null }) }),
})`
    : ''
}`,
        },
      ],
      { vendor },
    )
    if (index > 1) return source
    const file = join(source.snapshot.directory, 'package.json')
    const manifest = JSON.parse(readFileSync(file, 'utf8'))
    manifest.agnes.bundles = {
      [index === 0 ? 'a' : 'b']:
        index === 0
          ? { profile: { providers: { loop: { provider: 'fixture.business', version: '1.0.0' } } } }
          : {},
    }
    if (index === 0) {
      manifest.agnes.plugins[0].inject.push('providers')
      const entry = join(source.snapshot.directory, 'index.js')
      writeFileSync(
        entry,
        "import { loopKind } from '@agnes/extension-api'\n" +
          readFileSync(entry, 'utf8').replace(
            "inject: ['hooks', 'eventLog', 'self', 'tools']",
            "inject: ['hooks', 'eventLog', 'self', 'tools', 'providers']",
          ),
      )
    }
    writeFileSync(file, JSON.stringify(manifest))
    return {
      ...source,
      snapshot: {
        ...source.snapshot,
        treeIntegrity: hashDirectory(source.snapshot.directory, { exclude: [] }),
      },
    }
  })
  const options = {
    script: [],
    disableSessionTitle: true,
    extensionLoader: createLoader({ cacheDir: scratch(), hostRoot: process.cwd(), agnesVersion: '0.0.0' }),
    // A live deployment starts with no bundles, then receives both through publication.
    runtimePluginSources: async () => sources,
  }
  const row = (vendor: string, disabled = false) =>
    createPluginRow({
      ...pluginRow('ext:' + vendor, 'plugin', disabled, { vendor }),
      snapshotDigest: `sha256-${'8'.repeat(64)}`,
      exportName: 'plugin',
      inject:
        vendor === 'acme/a'
          ? ['hooks', 'eventLog', 'self', 'tools', 'providers']
          : ['hooks', 'eventLog', 'self', 'tools'],
    })
  return { ids, sources, options, row }
}

it.each([false, true])(
  'isolates bundle tools from default and other bundles (boot snapshots=%s)',
  async (bootSnapshots) => {
    const { ids, sources, options, row } = bundleFixture()
    const fixture = await pluginHost(sources, {
      ...options,
      ...(bootSnapshots ? { runtimePluginSnapshots: sources } : {}),
    })
    const dataDir = fixture.dataDir
    const target = targetOf(ids.map((vendor) => row(vendor)))
    try {
      await fixture.host.applyRuntimeTarget(target)
      const normal = await fixture.host.createSession({ key: 'default-tools', cwd: dataDir })
      // A default composition uses the same declared-source vocabulary as its control container.
      if (bootSnapshots)
        expect((await fixture.host.applyRuntimeTarget(target)).publication?.containers).toHaveLength(1)
      const a = await fixture.host.createSession({ key: 'bundle-a', cwd: dataDir, bundles: ['acme/a#a'] })
      const b = await fixture.host.createSession({ key: 'bundle-b', cwd: dataDir, bundles: ['acme/b#b'] })
      for (const [session, expected] of [
        [normal, ['fixture_2']],
        [a, ['fixture_0', 'fixture_2']],
        [b, ['fixture_1', 'fixture_2']],
      ] as const) {
        const tools = session.currentTools()
        expect(
          tools
            .list()
            .filter((tool) => tool.name.startsWith('fixture_'))
            .map((tool) => tool.name)
            .sort(),
        ).toEqual(expected)
        expect(
          tools
            .snapshot(0)
            .defs.filter((tool) => tool.name.startsWith('fixture_'))
            .map((tool) => tool.name)
            .sort(),
        ).toEqual(expected)
        for (let i = 0; i < 3; i++)
          expect(!!tools.resolve('fixture_' + i)).toBe(new Set<string>(expected).has('fixture_' + i))
      }
      expect(
        fixture.host.compositionSessions?.().find((session) => session.sessionKey === a.key)?.toolGroups,
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            packageId: 'acme/a',
            reason: 'bundle',
            bundles: ['acme/a#a'],
            tools: ['fixture_0'],
          }),
        ]),
      )
      const manifestFile = join(sources[0]!.snapshot.directory, 'package.json')
      const manifestBytes = readFileSync(manifestFile, 'utf8')
      try {
        writeFileSync(manifestFile, '{}')
        await expect(fixture.host.createSession({ key: 'unverified-bundle', cwd: dataDir })).rejects.toThrow(
          'E_COMPOSITION_BUNDLE_INTEGRITY',
        )
        expect(a.currentTools().resolve('fixture_0')).toBeDefined()
      } finally {
        writeFileSync(manifestFile, manifestBytes)
      }
      await normal.close()
      await a.close()
      await b.close()
    } finally {
      await fixture.host.close()
    }
  },
  90_000,
)

it('drains a disabled business bundle while existing sessions retain their code', async () => {
  const { ids, sources, options, row } = bundleFixture()
  const fixture = await pluginHost(sources, options)
  const dataDir = fixture.dataDir
  try {
    await fixture.host.applyRuntimeTarget(targetOf(ids.map((vendor) => row(vendor))))
    expect(await fixture.host.sessionBundleCatalog?.()).toHaveProperty('acme/a#a')
    const normal = await fixture.host.createSession({ key: 'default-tools', cwd: dataDir })
    const a = await fixture.host.createSession({ key: 'bundle-a', cwd: dataDir, bundles: ['acme/a#a'] })
    // The bundle session's own loop does not hold its package against a disable: its code is retained.
    expect(
      fixture.host.providerCatalogs!()
        .flat()
        .filter((entry) => entry.sourcePackage === 'acme/a' && entry.selectedFor.length > 0),
    ).toEqual([])
    expect(
      (await fixture.host.applyRuntimeTarget(targetOf(ids.map((vendor) => row(vendor, vendor === 'acme/a')))))
        .ok,
    ).toBe(true)
    expect(
      fixture.host.pluginGenerationStatus!().plugins.find((item) => item.id === 'acme/general'),
    ).toMatchObject({ state: 'active' })
    const disabled = targetOf(ids.map((vendor) => row(vendor, vendor !== 'acme/b')))
    const report = await fixture.host.applyRuntimeTarget(disabled)
    expect(report.ok, JSON.stringify(report)).toBe(true)
    expect(await fixture.host.sessionBundleCatalog?.()).not.toHaveProperty('acme/a#a')
    expect(normal.currentTools().resolve('fixture_2')).toBeDefined()
    expect(a.loop).toEqual({ id: 'fixture.business', version: '1.0.0' })
    const generations = new RuntimeGenerationSnapshotStore(join(dataDir, 'profiles', 'local-dev'))
    expect(generations.session(a.key)?.loop).toEqual(a.loop)
    expect(a.currentTools().resolve('fixture_0')).toBeDefined()
    await expect(
      fixture.host.createSession({ key: 'disabled-business', cwd: dataDir, bundles: ['acme/a#a'] }),
    ).rejects.toThrow()
    await expect(fixture.host.migrateSessionGeneration!('bundle-a')).rejects.toThrow(
      'E_GENERATION_LOOP_INCOMPATIBLE',
    )
    expect(fixture.host.pluginGenerationStatus!().plugins.find((item) => item.id === 'acme/a')).toMatchObject(
      { state: 'draining' },
    )
    const fresh = await fixture.host.createSession({ key: 'after-disable', cwd: dataDir })
    expect(fresh.currentTools().resolve('fixture_2')).toBeUndefined()
    await fresh.close()
    await normal.close()
    await a.close()
  } finally {
    await fixture.host.close()
  }
}, 90_000)

it('retains a cold bundle pin after the live general plugin is disabled', async () => {
  const { ids, sources, options, row } = bundleFixture()
  let fixture = await pluginHost(sources, options)
  const dataDir = fixture.dataDir
  try {
    await fixture.host.applyRuntimeTarget(targetOf(ids.map((vendor) => row(vendor))))
    const a = await fixture.host.createSession({ key: 'bundle-a', cwd: dataDir, bundles: ['acme/a#a'] })
    const pin = a.pluginGenerationId
    const report = await fixture.host.applyRuntimeTarget(
      targetOf(ids.map((vendor) => row(vendor, vendor === 'acme/general'))),
    )
    expect(report.ok, JSON.stringify(report)).toBe(true)
    await a.close()
    await fixture.host.close()
    fixture = await pluginHost(sources, { ...options, dataDir })
    const reopened = await fixture.host.createSession({ key: 'bundle-a', cwd: dataDir })
    expect(reopened.pluginGenerationId).toBe(pin)
    expect(reopened.currentTools().resolve('fixture_0')).toBeDefined()
    expect(reopened.currentTools().resolve('fixture_1')).toBeUndefined()
    expect(reopened.currentTools().resolve('fixture_2')).toBeDefined()
    await reopened.close()
  } finally {
    await fixture.host.close()
  }
}, 90_000)

function presetCompositionFixture() {
  const root = mkdtempSync(join(tmpdir(), 'agnes-compositions-'))
  let refuseWriter = false
  const options = {
    dataDir: root,
    script: [],
    disableSessionTitle: true,
    provider: (profile: import('@agnes/host-common/profile/types').ResolvedProfile) => {
      if (refuseWriter && profile.compaction?.engine === 'fixture')
        throw new Error('writer model candidate refused')
      return new ScriptedProvider({
        models: profile.provider.routes?.flatMap((route) => route.models ?? []) ?? [],
        scripts: [],
      })
    },
    profileInputs: {
      // This static fixture belongs to a builtin package, so live plugin publication retains it.
      bundleCatalog: parsePackageBundles('@agnes/ai', {
        reader: { profile: { tools: ['read'] } },
      }),
      user: {
        name: 'local-dev',
        composition: {},
        presets: { default: 'reader', allowed: ['reader', 'writer', 'observer'] },
      },
    },
    allowed: ['reader', 'writer', 'observer'],
    presets: {
      observer: { name: 'observer', extends: 'standard', composition: { tools: ['read', 'write'] } },
      reader: { name: 'reader', extends: 'standard', composition: { tools: ['read'] } },
      writer: {
        name: 'writer',
        extends: 'standard',
        providers: { compaction: { provider: 'fixture' } },
        composition: { tools: ['write'] },
      },
    },
    packageDirs: { '@agnes/base': fileURLToPath(new URL('../../../base', import.meta.url)) },
    packages: {
      '@agnes/code': {
        plugins: [
          {
            declaration: {
              id: 'compaction-engine:fixture',
              export: 'fixture',
              default: true,
              inject: ['providers'],
              provide: [],
              runtime: 'in-process' as const,
            },
            entry: normalizePluginExport({
              inject: ['providers'],
              apply(ctx) {
                ctx.providers.registerHost(compactionKind, '@agnes/host', {
                  id: 'fixture',
                  version: '1.0.0',
                  create: () => ({
                    shouldCompact: () => false,
                    compact: async () => null,
                  }),
                })
              },
            }),
          },
        ],
      },
    },
  }
  return {
    root,
    options,
    refuseWriter: (value: boolean) => {
      refuseWriter = value
    },
  }
}

it('isolates preset compositions and keeps session bundle choices immutable', async () => {
  const { root, options } = presetCompositionFixture()
  let host: Awaited<ReturnType<typeof createTestHost>>['host'] | undefined
  try {
    host = (await createTestHost(options)).host
    const reader = await host.createSession({ key: 'reader-session', preset: 'reader', cwd: root })
    const writer = await host.createSession({ key: 'writer-session', preset: 'writer', cwd: root })
    const security = host.securityStatus?.()
    expect(validateAgainst(RuntimeSecurityStatus, security).ok).toBe(true)
    expect(security?.workspaces).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sessionId: reader.key,
          path: nativeRealpathSync(root),
          preset: 'reader',
          provider: 'local',
        }),
        expect.objectContaining({
          sessionId: writer.key,
          path: nativeRealpathSync(root),
          preset: 'writer',
          provider: 'local',
        }),
      ]),
    )
    expect(JSON.stringify(security)).not.toContain('confine')
    expect(reader.pluginGenerationId).toBeTruthy()
    expect(writer.pluginGenerationId).not.toBe(reader.pluginGenerationId)
    expect(reader.currentTools().resolve('read')).toBeDefined()
    expect(reader.currentTools().resolve('write')).toBeUndefined()
    expect(writer.currentTools().resolve('write')).toBeDefined()
    expect(
      writer
        .currentTools()
        .snapshot(0)
        .defs.map((tool) => tool.name),
    ).toEqual(['write'])
    expect(host.kernel.get(reader.key)).toBe(reader)
    expect(host.kernel.get(writer.key)).toBe(writer)
    expect(host.compositionSessions?.()).toHaveLength(2)
    const beforeSkills = buildCompleteRuntimeTarget({
      rows: host.extensionRows.current().filter((row) => row.id === 'ext:agnes/skills'),
      resources: host.runtimeTargetSnapshot!().resource.resources,
    }).target
    await host.refreshSkillRow({
      list: () => [],
      read: () => ({ ok: false, code: 'NOT_FOUND' }),
      readFile: () => ({ ok: false, code: 'NOT_FOUND' }),
    })
    expect(await host.applyRuntimeTarget(beforeSkills)).toMatchObject({ ok: true })
    const rows = await host.extensionRows.apply(host.extensionRows.current())
    expect(rows).toMatchObject({ ok: true })
    expect(host.compositionPublicationStatus?.()).toMatchObject({
      operation: 'extension-rows',
      ok: true,
      containers: [{ status: 'applied' }, { status: 'applied' }],
    })
    expect(
      host.compositionSessions?.().find((session) => session.sessionKey === writer.key)?.providers.compaction,
    ).toEqual({ engine: 'fixture' })
    await expect(host.setSessionPreset(reader.key, 'writer')).rejects.toThrow('separate Host generation')
    const observer = await host.createSession({
      key: 'observer-session',
      preset: 'observer',
      cwd: root,
      bundles: ['@agnes/ai#reader'],
    })
    expect(observer.currentTools().resolve('write')).toBeUndefined()
    const status = host.pluginGenerationStatus!()
    expect(status.generations.flatMap((generation) => generation.sessions ?? [])).toEqual(
      expect.arrayContaining([reader, writer, observer].map((session) => ({ key: session.key, open: true }))),
    )
    for (const generation of status.generations)
      expect(generation.openSessions).toBe(
        (generation.sessions ?? []).filter((session) => session.open).length,
      )
    await expect(host.createSession({ key: observer.key, cwd: root, bundles: [] })).rejects.toThrow(
      'immutable',
    )
    await expect(
      host.createSession({ key: 'missing-bundle', cwd: root, bundles: ['missing#bundle'] }),
    ).rejects.toThrow('unknown bundle')
    await observer.close()
    const profileDir = join(root, 'profiles', 'local-dev')
    // Use the same durable directory as createTestHost's production Host options.
    const bindings = new CompositionSessionStore(profileDir)
    expect(bindings.read(reader.key)?.tree.preset).toBe('reader')
    expect(bindings.read(observer.key)?.tree.sessionBundles).toEqual(['@agnes/ai#reader'])
    expect(bindings.read(observer.key)?.tree.sources.tools).toEqual({
      layer: 'session',
      name: '@agnes/ai#reader',
    })
    expect(await readLiveCompositionSessions(profileDir)).toHaveLength(2)
    await reader.close()
    expect(await readLiveCompositionSessions(profileDir)).toHaveLength(1)
    await writer.close()
  } finally {
    await host?.close()
    rmSync(root, { recursive: true, force: true })
  }
}, 90_000)

it('publishes model changes per composition and reports a partial provider refusal', async () => {
  const { root, options, refuseWriter } = presetCompositionFixture()
  const { host } = await createTestHost(options)
  try {
    const reader = await host.createSession({ key: 'reader-session', preset: 'reader', cwd: root })
    const writer = await host.createSession({ key: 'writer-session', preset: 'writer', cwd: root })
    const observer = await host.createSession({
      key: 'observer-session',
      preset: 'observer',
      cwd: root,
      bundles: ['@agnes/ai#reader'],
    })
    // Worker profiles arrive as JSON; object field order cannot prevent a model-only publication.
    const next = JSON.parse(JSON.stringify(host.profile), (_key, value) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).reverse())
        : value,
    ) as ResolvedProfile
    const route = next.provider.routes?.find((route: RouteDecl) => route.route === 'gw')
    const first = route?.models?.[0]
    if (!route || !first) throw new Error('fixture route missing')
    route.models = [...(route.models ?? []), { ...first, id: 'live-model', name: 'live-model' }]
    await expect(host.applyModelProfile({ ...next, dataDir: join(root, 'other-backend') })).rejects.toThrow(
      'non-model configuration requires restart',
    )
    refuseWriter(true)
    const partial = await host.applyModelProfile(next)
    expect(partial).toMatchObject({
      operation: 'models',
      ok: false,
      recovery: 'retry-same-input',
      containers: [
        { status: 'applied' },
        { status: 'failed', error: expect.stringContaining('writer model candidate refused') },
        { status: 'applied' },
      ],
    })
    expect(() => assertHostPublication(partial)).toThrow('applied to 2/3 containers')
    expect(host.compositionPublicationStatus?.()).toEqual(partial)
    await reader.setModel({ slot: 'primary', route: route.route, model: 'live-model' })
    await expect(
      writer.setModel({ slot: 'primary', route: route.route, model: 'live-model' }),
    ).rejects.toThrow('E_MODEL_UNKNOWN')
    await observer.setModel({ slot: 'primary', route: route.route, model: 'live-model' })
    refuseWriter(false)
    expect(await host.applyModelProfile(next)).toMatchObject({ ok: true })
    await writer.setModel({ slot: 'primary', route: route.route, model: 'live-model' })
    await reader.close()
    await writer.close()
    await observer.close()
  } finally {
    await host.close()
    rmSync(root, { recursive: true, force: true })
  }
}, 90_000)

it('restores and migrates pinned preset and bundle compositions after a cold reopen', async () => {
  const { root, options } = presetCompositionFixture()
  let host: Awaited<ReturnType<typeof createTestHost>>['host'] | undefined
  try {
    host = (await createTestHost(options)).host
    const reader = await host.createSession({ key: 'reader-session', preset: 'reader', cwd: root })
    const writer = await host.createSession({ key: 'writer-session', preset: 'writer', cwd: root })
    const observer = await host.createSession({
      key: 'observer-session',
      preset: 'observer',
      cwd: root,
      bundles: ['@agnes/ai#reader'],
    })
    await observer.close()
    const profileDir = join(root, 'profiles', 'local-dev')
    const bindings = new CompositionSessionStore(profileDir)
    const generation = reader.pluginGenerationId
    await reader.close()
    expect(await readLiveCompositionSessions(profileDir)).toHaveLength(1)
    await writer.close()
    await host.close()
    host = (await createTestHost(options)).host
    const retainedIds = host.pluginGenerationStatus!().generations.map((entry) => entry.id)
    const resumed = await host.createSession({ key: 'reader-session', cwd: root })
    expect(resumed.pluginGenerationId).toBe(generation)
    // Cold admission restores retained code; it must not persist scratch/default generations.
    expect(
      host.pluginGenerationStatus!()
        .generations.map((entry) => entry.id)
        .sort(),
    ).toEqual(retainedIds.sort())
    expect(resumed.currentTools().resolve('write')).toBeUndefined()
    expect(
      host
        .sessionCapabilities?.(resumed.key)
        .tools.filter((tool) => tool.enabled)
        .map((tool) => tool.id),
    ).toEqual(
      resumed
        .currentTools()
        .list()
        .map((tool) => tool.name),
    )
    expect(host.sessionCapabilities?.(resumed.key).codePin.generationId).toBe(generation)
    await resumed.close()
    // Restart reuses the durable composition head; only a real publication needs migration.
    expect(await host.migrateSessionGeneration?.(resumed.key)).toMatchObject({
      generationId: generation,
      changed: false,
    })
    const rows = host.extensionRows.current()
    expect(rows.some((row) => row.id === 'ext:agnes/refine')).toBe(true)
    expect(
      await host.applyRuntimeTarget(
        buildCompleteRuntimeTarget({
          rows: rows.filter((row) => row.id !== 'ext:agnes/refine'),
          resources: host.runtimeTargetSnapshot!().resource.resources,
        }).target,
      ),
    ).toMatchObject({ ok: true })
    const migration = await host.migrateSessionGeneration?.(resumed.key)
    expect(migration?.changed).toBe(true)
    expect(bindings.read(resumed.key)?.tree.preset).toBe('reader')
    const migrated = await host.createSession({ key: resumed.key, cwd: root })
    expect(migrated.pluginGenerationId).toBe(migration?.generationId)
    expect(migrated.currentTools().resolve('write')).toBeUndefined()
    await migrated.close()
    const bundledResume = await host.createSession({ key: observer.key, cwd: root })
    expect(bundledResume.currentTools().resolve('write')).toBeUndefined()
    await bundledResume.close()
    await host.releaseSessionGeneration?.(resumed.key)
    expect(bindings.read(resumed.key)).toBeUndefined()
  } finally {
    await host?.close()
    rmSync(root, { recursive: true, force: true })
  }
}, 180_000)

it('publishes a restarted worker’s delivered target on each composition’s earlier generation', async () => {
  const { root, options } = presetCompositionFixture()
  // Like the daemon's, this target names no Host-default rows, so it differs from every boot target.
  const delivered = buildCompleteRuntimeTarget({ rows: [], resources: { mcp: [], skills: {} } }).target
  const generationsDir = join(root, 'profiles', 'local-dev', '.runtime-generations')
  const durable = () => ({
    generations: readdirSync(generationsDir)
      .filter((name) => /^[a-f0-9-]{36}$/.test(name))
      .sort(),
    heads: readdirSync(join(generationsDir, 'heads'))
      .sort()
      .map((name) => readFileSync(join(generationsDir, 'heads', name), 'utf8')),
  })
  let host: Awaited<ReturnType<typeof createTestHost>>['host'] | undefined
  try {
    host = (await createTestHost(options)).host
    await host.applyRuntimeTarget(delivered)
    // The writer preset selects another composition and profile, so it opens its own container.
    const writer = await host.createSession({ key: 'writer-session', preset: 'writer', cwd: root })
    const pinned = writer.pluginGenerationId
    await writer.close()
    await host.close()
    const before = durable()
    expect(before.heads).toHaveLength(2)
    host = (await createTestHost(options)).host
    await host.applyRuntimeTarget(delivered)
    const resumed = await host.createSession({ key: 'writer-session', cwd: root })
    expect(resumed.pluginGenerationId).toBe(pinned)
    await resumed.close()
    await host.close()
    expect(durable()).toEqual(before)
  } finally {
    await host?.close()
    rmSync(root, { recursive: true, force: true })
  }
}, 180_000)

it('restricts Skill reads and optional panels to the selected resources and slots', async () => {
  let listed = [
    { resourceId: 'visible', name: 'read' },
    { resourceId: 'hidden', name: 'write' },
  ]
  const input = {
    list: () => listed,
    read: () => ({ ok: true }),
    readFile: () => ({ ok: true }),
    readRoots: () => ['/broad'],
  } as unknown as SkillRuntimeInput
  const skills = compositionSkills(input, { skills: ['read'] })!
  expect(skills.list().map((skill) => skill.resourceId)).toEqual(['visible'])
  expect(skills.read('hidden', { sessionKey: 'fixture' })).toEqual({ ok: false, code: 'UNAUTHORIZED' })
  expect(skills.readFile('hidden', 'revision', 'SKILL.md', { sessionKey: 'fixture' })).toEqual({
    ok: false,
    code: 'UNAUTHORIZED',
  })
  expect(skills.readRoots?.()).toEqual([])
  const bound = compositionSkills(input, { skills: [] }, new Map(), (key) =>
    key === 'child'
      ? { mcp: [], skills: ['visible'] }
      : key === 'empty-child'
        ? { mcp: [], skills: [] }
        : undefined,
  )!
  expect(bound.read('visible', { sessionKey: 'child' })).toEqual({ ok: true })
  expect(bound.read('hidden', { sessionKey: 'child' })).toEqual({ ok: false, code: 'UNAUTHORIZED' })
  expect(bound.readFile('visible', 'revision', 'SKILL.md', { sessionKey: 'empty-child' })).toEqual({
    ok: false,
    code: 'UNAUTHORIZED',
  })
  expect(bound.readRoots?.()).toEqual(['/broad'])
  const scoped = (key: string) =>
    bound.scopeWorkspace!('/w', key, async () => {
      await Promise.resolve()
      return { ids: bound.list().map((skill) => skill.resourceId), roots: bound.readRoots?.() }
    })
  expect(await Promise.all([scoped('child'), scoped('fixture'), scoped('empty-child')])).toEqual([
    { ids: ['visible'], roots: [] },
    { ids: ['visible', 'hidden'], roots: ['/broad'] },
    { ids: [], roots: [] },
  ])
  // A live catalog may refresh between reads; each returned list must use one catalog snapshot.
  const snapshot = listed
  const refreshing = compositionSkills(
    {
      ...input,
      list: () => {
        const current = input.list()
        listed = []
        return current
      },
    },
    { skills: ['read'] },
  )!
  expect(refreshing.list().map((skill) => skill.resourceId)).toEqual(['visible'])
  listed = snapshot

  listed = [
    { resourceId: 'replacement', name: 'read' },
    { resourceId: 'added-hidden', name: 'write' },
  ]
  expect(skills.list().map((skill) => skill.resourceId)).toEqual(['replacement'])
  expect(bound.read('replacement', { sessionKey: 'child' })).toEqual({ ok: false, code: 'UNAUTHORIZED' })
  expect(skills.read('visible', { sessionKey: 'fixture' })).toEqual({ ok: false, code: 'UNAUTHORIZED' })
  expect(skills.read('added-hidden', { sessionKey: 'fixture' })).toEqual({ ok: false, code: 'UNAUTHORIZED' })
  const location = ['acme/skills', 'refund', 'skills/refund'].join('\0')
  const resourceId = skillResourceIdAt(
    { scope: 'package', rootKey: 'package', priority: 50, path: '' },
    location,
  )
  const owners = compositionSkillOwners([
    {
      snapshot: {
        packageId: 'acme/skills',
        contributions: [{ kind: 'skill', id: 'refund', path: 'skills/refund' }],
      },
    } as unknown as RuntimePluginSnapshot,
  ])
  expect([...owners]).toEqual([[resourceId, 'acme/skills']])
  const packageSkills = {
    ...input,
    list: () => [{ resourceId, name: 'refund' }],
  } as unknown as SkillRuntimeInput
  const denied = compositionSkills(
    packageSkills,
    { packages: [{ id: 'acme/skills', source: 'builtin:acme/skills', enabled: false }] },
    owners,
  )!
  expect(denied.list()).toEqual([])
  expect(denied.read(resourceId, { sessionKey: 'fixture' })).toEqual({ ok: false, code: 'UNAUTHORIZED' })
  expect(
    compositionModuleAllowed({ shell: { slots: ['sidebar'] } }, { id: 'panel', slots: ['sidebar'] }),
  ).toBe(true)
  expect(
    compositionModuleAllowed(
      { shell: { slots: ['sidebar'] } },
      { id: 'panel', slots: ['sidebar', 'footer'] },
    ),
  ).toBe(false)
  expect(compositionModuleAllowed({ shell: { modules: [] } }, { id: 'panel' })).toBe(false)
  expect(compositionModuleAllowed({ surfaces: [] }, { id: 'panel' })).toBe(false)
  expect(compositionSurfaceAllowed(undefined, 'web')).toBe(true)
  expect(compositionSurfaceAllowed({ surfaces: [] }, 'acp')).toBe(false)
})

it('filters registered MCP identities without confusing slug collisions or long server ids', () => {
  const registry = new ToolRegistry()
  const ids = ['a.b', 'a_b', 'My.Server--2', '...', 'long-'.repeat(30)]
  for (const id of ids)
    for (const name of [mcpPublicToolName(id, 'read')])
      registry.add(
        defineTool({
          name,
          description: 'Read the selected server',
          parameters: Type.Object({}),
          meta: {
            isReadOnly: true,
            isDestructive: false,
            isConcurrencySafe: true,
            isOpenWorld: false,
            replay: 'safe',
            requiresApproval: 'never',
            costHint: {},
            deferLoading: true,
          },
          execute: async () => ({ content: [] }),
        }),
        { source: 'fixture', trust: 'builtin' },
      )
  for (const id of ids) {
    const tools = compositionTools(registry, { mcp: ['mcp/' + id] })
    const name = mcpPublicToolName(id, 'read')
    const names = [name]
    expect(tools.list().map((tool) => tool.name)).toEqual(names)
    expect(tools.size).toBe(1)
    expect(tools.resolve(name)).toBeDefined()
    expect(tools.snapshot(0).defs.map((tool) => tool.name)).toEqual([...names].sort())
    expect(tools.resolve(mcpPublicToolName(ids.find((other) => other !== id)!, 'read'))).toBeUndefined()
    expect(tools.snapshot(0).byName.get(name)?.meta.deferLoading).toBe(true)
    const explicit = compositionTools(registry, { tools: [name] }).snapshot(0)
    expect(explicit.defs.map((tool) => tool.name)).toEqual(names)
    expect(explicit.byName.get(name)?.meta.deferLoading).toBe(false)
    expect(registry.snapshot(0).byName.get(name)?.meta.deferLoading).toBe(true)
  }
  const tree = {
    profile: 'local-dev',
    preset: 'standard',
    permission: 'full-access',
    bundles: [],
    selection: {},
    sources: {},
    rows: [],
    hash: `sha256-${'0'.repeat(64)}`,
  }
  // One status read must describe one authorized catalog, even if the next read changes selection.
  let selected = 'a.b'
  const live = compositionTools(registry, {}, undefined, () => {
    const current = selected
    selected = 'a_b'
    return resolveSessionCapabilities({
      selection: { mcp: [`mcp/${current}`] },
      installed: { tools: capabilityToolCatalog(registry) },
    })
  })
  for (const id of ['a.b', 'a_b'])
    expect(compositionToolGroups(live, tree)).toEqual([
      {
        packageId: 'fixture',
        reason: 'official-default',
        bundles: [],
        tools: [mcpPublicToolName(id, 'read')],
      },
    ])
  expect(registry.size).toBe(ids.length)
})

it('retains a legacy session deployment when bundles are configured after its first boot', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agnes-legacy-composition-'))
  expect(existsSync(join(root, 'profiles'))).toBe(false)
  let host: Awaited<ReturnType<typeof createTestHost>>['host'] | undefined
  try {
    host = (
      await createTestHost({
        dataDir: root,
        script: [],
        packageDirs: { '@agnes/base': fileURLToPath(new URL('../../../base', import.meta.url)) },
      })
    ).host
    expect(existsSync(join(root, 'profiles'))).toBe(true)
    const original = await host.createSession({ key: 'before-bundles', cwd: root })
    const generation = original.pluginGenerationId
    const loop = original.loop
    expect(new CompositionSessionStore(join(root, 'profiles', 'local-dev')).read(original.key)?.legacy).toBe(
      true,
    )
    await original.close()
    await host.close()
    host = (
      await createTestHost({
        dataDir: root,
        script: [],
        packageDirs: { '@agnes/base': fileURLToPath(new URL('../../../base', import.meta.url)) },
        profileInputs: { user: { name: 'local-dev', composition: { tools: ['read'] } } },
      })
    ).host
    const resumed = await host.createSession({ key: 'before-bundles', cwd: root })
    expect(resumed.pluginGenerationId).toBe(generation)
    expect(resumed.loop).toEqual(loop)
    expect(resumed.currentTools().resolve('write')).toBeDefined()
    expect(host.sessionCapabilities?.(resumed.key).tools.find((tool) => tool.id === 'write')?.enabled).toBe(
      true,
    )
    await resumed.close()
    await host.releaseSessionGeneration?.(resumed.key)
    expect(new CompositionSessionStore(join(root, 'profiles', 'local-dev')).read(resumed.key)).toBeUndefined()
  } finally {
    await host?.close()
    rmSync(root, { recursive: true, force: true })
  }
}, 90_000)

it.each([false, true])(
  'restores retired pins (enabled=%s)',
  async (enabled) => {
    const root = mkdtempSync(join(tmpdir(), 'agnes-composition-update-'))
    let host: Awaited<ReturnType<typeof createTestHost>>['host'] | undefined
    const id = 'acme/composition-code'
    const source = (version: string): RuntimePluginSnapshot => {
      const directory = join(root, version)
      mkdirSync(directory)
      writeFileSync(join(directory, 'index.mjs'), version)
      writeFileSync(
        join(directory, 'package.json'),
        JSON.stringify({
          name: id,
          version: '0.2.2',
          exports: './index.mjs',
          agnes: {
            plugins: [{ apiRange: '^5.0.0', export: 'main', id: 'ext:composition-code', inject: ['tools'] }],
          },
        }),
      )
      const integrity = hashDirectory(directory, { exclude: [] })
      return {
        snapshot: {
          profile: 'local-dev',
          packageId: id,
          version: '0.2.2',
          snapshotId: integrity,
          integrity,
          treeIntegrity: integrity,
          capabilityHash: capabilityHash({ dependencies: {} }),
          directory,
          contributions: [],
        },
        generation: 1,
        trusted: true,
      }
    }
    const one = source('1.0.0'),
      two = source('2.0.0')
    let available = [one, two]
    try {
      const options: Parameters<typeof createTestHost>[0] = {
        dataDir: root,
        script: [],
        allowed: ['standard', 'observer'],
        presets: {
          observer: { name: 'observer', extends: 'standard', composition: { tools: ['code_version'] } },
        },
        profileInputs: {
          user: { name: 'local-dev', composition: {}, packages: [{ id, source: 'fixture' }] },
        },
        lock: {
          packages: Object.fromEntries([
            ...['@agnes/ai', '@agnes/base', '@agnes/code'].map((id) => [
              id,
              {
                version: '0.1.0',
                source: { type: 'builtin', ref: 'builtin' },
                integrity: 'builtin:0.1.0',
                trust: 'builtin',
                enabled: true,
              },
            ]),
            [
              id,
              {
                version: one.snapshot.version,
                integrity: one.snapshot.integrity,
                trust: 'trusted',
                enabled: true,
              },
            ],
          ]),
        },
        packageDirs: { [id]: one.snapshot.directory },
        runtimePluginSnapshots: [one],
        runtimePluginSources: async () => available,
        extensionLoader: {
          async import(file) {
            const version = readFileSync(file, 'utf8')
            return {
              main: {
                inject: ['tools'],
                apply(ctx: import('@agnes/cordis').Context) {
                  ctx.tools.register({
                    name: 'code_version',
                    description: version,
                    parameters: Type.Object({}),
                    meta: {
                      isReadOnly: true,
                      isDestructive: false,
                      isConcurrencySafe: true,
                      isOpenWorld: false,
                      replay: 'safe',
                      costHint: {},
                      deferLoading: false,
                      requiresApproval: 'never',
                    },
                    async execute() {
                      return { content: [{ type: 'text', text: version }] }
                    },
                  })
                },
              },
            }
          },
        },
      }
      host = (await createTestHost(options)).host
      const old = await host.createSession({ key: 'old-code', cwd: root })
      const oldWorker = await host.createSession({ key: 'old-worker', preset: 'observer', cwd: root })
      const hotRoles = await Promise.all([
        host.createSession({ key: 'hot-main', cwd: root }),
        host.createSession({ key: 'hot-worker', preset: 'observer', cwd: root }),
      ])
      const base = host.runtimeTargetSnapshot?.()
      if (!base) throw new Error('missing published target')
      const nextTarget = buildCompleteRuntimeTarget({
        rows: [
          createPluginRow({
            id: 'ext:composition-code',
            plugin: `${id}@${two.snapshot.snapshotId}/main`,
            snapshotDigest: two.snapshot.integrity,
            exportName: 'main',
            entryRevision: two.snapshot.integrity,
            extrasRevision: 'none',
            mountRevision: 'host-ordinary-row:v1',
            inject: ['tools'],
          }),
        ],
        resources: base.resource.resources,
      }).target
      await host.applyRuntimeTarget(nextTarget)
      for (const session of hotRoles) {
        await session.close()
        const result = await host.migrateSessionGeneration!(session.key, {
          expectedPackage: { id, integrity: two.snapshot.integrity },
        })
        const migrated = await host.createSession({ key: session.key, cwd: root })
        expect(migrated.pluginGenerationId).toBe(result.generationId)
        expect(migrated.currentTools().resolve('code_version')?.description).toBe('2.0.0')
        await migrated.close()
      }
      available = [two]
      rmSync(one.snapshot.directory, { recursive: true, force: true })
      const current = await host.createSession({ key: 'new-composition', preset: 'observer', cwd: root })
      expect(current.currentTools().resolve('code_version')?.description).toBe('2.0.0')
      expect(old.currentTools().resolve('code_version')?.description).toBe('1.0.0')
      // Installation trust is independent of source retention and desired enablement.
      const profileDir = join(root, 'profiles/local-dev')
      writeLock(profileDir, {
        ...emptyLock('local-dev', '0.1.0'),
        resolvedProfileHash: `sha256-${'0'.repeat(64)}`,
        seams: Object.fromEntries(
          ['approval', 'checkpoint', 'billing', 'verifier', 'repair', 'artifacts', 'principals'].map(
            (name) => [name, { provider: 'local' }],
          ),
        ),
        packages: {
          [id]: {
            version: two.snapshot.version,
            integrity: two.snapshot.integrity,
            treeIntegrity: two.snapshot.treeIntegrity,
            source: { type: 'file', ref: 'file:fixture' },
            trust: 'trusted',
            license: 'MIT',
            dependencies: {},
            previous: null,
            state: { installed: new Date(0).toISOString(), trusted: new Date(0).toISOString(), enabled },
            trustDecision: {
              integrity: two.snapshot.integrity,
              capabilityHash: two.snapshot.capabilityHash,
              decidedAt: new Date(0).toISOString(),
            },
          },
        },
      })
      const pin = old.pluginGenerationId
      await old.close()
      await oldWorker.close()
      await current.close()
      await host.close()
      host = (
        await createTestHost({
          ...options,
          profileInputs: {
            user: { name: 'local-dev', composition: {}, packages: [{ id, source: 'fixture', enabled }] },
          },
          lock: {
            packages: {
              ...options.lock?.packages,
              [id]: {
                version: two.snapshot.version,
                integrity: two.snapshot.integrity,
                trust: 'trusted',
                enabled,
              },
            },
          },
          packageDirs: enabled ? { [id]: two.snapshot.directory } : {},
          runtimePluginSnapshots: enabled ? [two] : [],
        })
      ).host
      const reopened = await host.createSession({ key: old.key, cwd: root })
      expect(reopened.pluginGenerationId).toBe(pin)
      expect(reopened.currentTools().resolve('code_version')?.description).toBe('1.0.0')
      if (enabled) {
        const fresh = await host.createSession({ key: 'after-restart', preset: 'observer', cwd: root })
        expect(fresh.pluginGenerationId).not.toBe(pin)
        expect(fresh.currentTools().resolve('code_version')?.description).toBe('2.0.0')
        const unavailable = buildCompleteRuntimeTarget({
          rows: nextTarget.tree.rows.map((row) =>
            createPluginRow({
              ...row,
              plugin: `${id}@sha256-${'f'.repeat(64)}/main`,
              snapshotDigest: two.snapshot.integrity,
              exportName: 'main',
            }),
          ),
          resources: nextTarget.resource.resources,
        }).target
        const refused = await host.applyRuntimeTarget(unavailable)
        expect(refused.ok).toBe(false)
        expect(JSON.stringify(refused.publication)).toContain('unavailable snapshot')
        expect(reopened.pluginGenerationId).toBe(pin)
        expect(reopened.currentTools().resolve('code_version')?.description).toBe('1.0.0')
        expect(fresh.currentTools().resolve('code_version')?.description).toBe('2.0.0')
        expect((await host.applyRuntimeTarget(nextTarget)).ok).toBe(true)
        // Both role compositions must migrate to the published bytes, even at the same semver.
        for (const session of [reopened, await host.createSession({ key: oldWorker.key, cwd: root })]) {
          expect(session.currentTools().resolve('code_version')?.description).toBe('1.0.0')
          await session.close()
          await expect(
            host.migrateSessionGeneration!(session.key, {
              expectedPackage: { id, integrity: one.snapshot.integrity },
            }),
          ).rejects.toThrow('migration target is not the published payload')
          const migration = await host.migrateSessionGeneration!(session.key, {
            expectedPackage: { id, integrity: two.snapshot.integrity },
          })
          expect(migration.changed).toBe(true)
          const migrated = await host.createSession({ key: session.key, cwd: root })
          expect(migrated.pluginGenerationId).toBe(migration.generationId)
          expect(migrated.currentTools().resolve('code_version')?.description).toBe('2.0.0')
          await migrated.close()
        }
      }
    } finally {
      await host?.close()
      rmSync(root, { recursive: true, force: true })
    }
  },
  90_000,
)

it('uses one MCP server decision for discovery and shared resource invocation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agnes-capability-mcp-'))
  const requested: string[] = []
  const unbind = ['allowed', 'denied'].map((id) =>
    bindMcpResourceServer(
      id,
      {
        id,
        supportsResources: true,
        listResources: async () => {
          requested.push(id)
          return { resources: [{ name: id, uri: 'fixture://' + id }] }
        },
      } as McpConnection,
      { id, transport: 'stdio', cmd: ['fixture'], defer: false },
    ),
  )
  const { host } = await createTestHost({
    dataDir: root,
    disableSessionTitle: true,
    packageDirs: { '@agnes/base': fileURLToPath(new URL('../../../base', import.meta.url)) },
    profileInputs: {
      user: { name: 'local-dev', composition: { mcp: ['mcp/allowed'], toolPolicy: { readOnly: true } } },
    },
    script: [
      // MCP resource tools load on demand: discovery first, then the same composition policy.
      [
        {
          type: 'toolcall_end' as const,
          via: 'native' as const,
          call: { toolUseId: '', name: 'tool_describe', args: { name: 'list_mcp_resources' }, ordinal: 0 },
        },
        { type: 'done' as const, reason: 'toolUse' as const },
      ],
      ...['denied', 'allowed'].map((server) => [
        {
          type: 'toolcall_end' as const,
          via: 'native' as const,
          call: { toolUseId: '', name: 'list_mcp_resources', args: { server }, ordinal: 0 },
        },
        { type: 'done' as const, reason: 'toolUse' as const },
      ]),
      [{ type: 'text_delta', delta: 'done' }],
    ],
  })
  try {
    for (const id of ['allowed', 'denied'])
      host.kernel.resources.register(
        { id: 'mcp/' + id, kind: 'mcp', name: id, description: 'fixture' },
        { source: 'agnes/fixture', trust: 'builtin' },
      )
    const session = await host.createSession({ key: 'mcp-capabilities', cwd: root })
    const capabilities = host.sessionCapabilities!(session.key)
    expect(validateAgainst(SessionCapabilitySet, capabilities).ok).toBe(true)
    expect(capabilities.mcp.filter((item) => item.enabled).map((item) => item.id)).toEqual(['mcp/allowed'])
    expect(
      session
        .toolCatalog()
        .resources.filter((item) => item.kind === 'mcp')
        .map((item) => item.id),
    ).toEqual(['mcp/allowed'])
    await session.enqueue('next-turn', {
      actor: session.d.actor,
      content: [{ type: 'text', text: 'read resources' }],
    })
    await session.run({ until: 'turn-end', signal: new AbortController().signal })
    const results = JSON.stringify(
      (await session.scan({ type: 'tool/result', toSeq: session.lastSeq })).map((row) => row.data),
    )
    expect(results).toContain('Tool denied by the selected composition policy.')
    expect(results).toContain('fixture://allowed')
    expect(requested).toEqual(['allowed'])
    await session.close()
  } finally {
    for (const dispose of unbind) dispose()
    await host.close()
    rmSync(root, { recursive: true, force: true })
  }
}, 90_000)

it('reclaims idle composition containers while preserving cold bindings', async () => {
  const root = scratch()
  const names = Array.from({ length: 8 }, (_, index) => `idle-${index}`)
  let created = 0
  let disposed = 0
  const { host } = await createTestHost({
    dataDir: root,
    disableSessionTitle: true,
    limits: { 'worker.generation_idle_close_ms': 0 },
    allowed: ['standard', ...names],
    presets: Object.fromEntries(
      names.map((name, index) => [
        name,
        {
          name,
          extends: 'standard',
          composition: { tools: ['read', 'write', 'ls'].filter((_, bit) => index & (1 << bit)) },
        },
      ]),
    ),
    profileInputs: {
      user: {
        name: 'local-dev',
        composition: {},
        presets: { default: 'standard', allowed: ['standard', ...names] },
      },
    },
    provider: (profile) => {
      created++
      return new ScriptedProvider({
        models: profile.provider.routes?.flatMap((route) => route.models ?? []) ?? [],
        scripts: [],
      })
    },
    onSeamClose: () => {
      disposed++
    },
  })
  try {
    const baseline = created - disposed
    const sessions = []
    for (const name of names) sessions.push(await host.createSession({ key: name, cwd: root, preset: name }))
    const generation = host.sessionGeneration?.(names[0]!)
    const peak = created - disposed
    for (const session of sessions.slice(1)) await session.close()
    await host.collectPluginGenerations?.()
    expect(created - disposed).toBe(baseline + 1)
    await sessions[0]?.close()
    await vi.waitFor(() => expect(created - disposed).toBe(baseline), { timeout: 5000 })
    const retained = created - disposed
    console.info(
      'EXECGUARD_COMPOSITION_MEASURE',
      JSON.stringify({ compositions: names.length, baseline, peak, retained, disposed }),
    )
    expect(retained).toBe(baseline)
    expect(host.sessionGeneration?.(names[0]!)).toBe(generation)
    const beforeReopen = created
    expect(host.kernel.get(names[0]!)).toBeUndefined()
    expect(() => host.kernel.session(names[0]!, {} as never)).toThrow('E_COMPOSITION_NOT_LIVE')
    expect(() => host.memory(root, names[0]!)).toThrow('E_COMPOSITION_NOT_LIVE')
    expect(
      (await host.readSessionRows(names[0]!, { limit: 3 })).some((row) => row.type === 'session/start'),
    ).toBe(true)
    const reopened = await host.createSession({ key: names[0]!, cwd: root })
    expect(created).toBeGreaterThan(beforeReopen)
    expect(reopened.pluginGenerationId).toBe(generation)
    expect(reopened.currentTools().list()).toHaveLength(0)
    await reopened.close()
  } finally {
    await host.close()
  }
  expect(disposed).toBe(created)
}, 90_000)

// Live status publishes on change. These cases read the status file right after each change, without
// waiting, and count describe calls: a periodic publisher would be late, or keep describing when idle.
const describedKeys = (from: number) =>
  vi
    .mocked(describeCapabilitySession)
    .mock.calls.slice(from)
    .map(([, session]) => session.key)
const describedCount = () => vi.mocked(describeCapabilitySession).mock.calls.length
const liveKeys = async (profileDir: string) =>
  (await readLiveCompositionSessions(profileDir)).map((session) => session.sessionKey).sort()
const liveSession = async (profileDir: string, key: string) =>
  (await readLiveCompositionSessions(profileDir)).find((session) => session.sessionKey === key)
const liveTools = async (profileDir: string, key: string) =>
  (await liveSession(profileDir, key))?.toolGroups?.flatMap((group) => group.tools) ?? []
const liveProbe = () =>
  defineTool({
    name: 'live_probe',
    description: 'Registered after the session opened',
    parameters: Type.Object({}),
    meta: {
      isReadOnly: true,
      isDestructive: false,
      isConcurrencySafe: true,
      isOpenWorld: false,
      replay: 'safe',
      requiresApproval: 'never',
      costHint: {},
      deferLoading: false,
    },
    execute: async () => ({ content: [] }),
  })

function liveStatusFixture() {
  const fixture = presetCompositionFixture()
  // The reader selects the probe by name, so a later registration is visible to it.
  fixture.options.presets.reader.composition.tools.push('live_probe')
  return { ...fixture, profileDir: join(fixture.root, 'profiles', 'local-dev') }
}

it('stops recomputing capabilities when nothing changes', async () => {
  const { root, options, profileDir } = liveStatusFixture()
  // Every timer is fake from before the Host exists, so neither an interval nor a re-armed timeout
  // could describe the idle sessions without the advance below running it.
  vi.useFakeTimers()
  const { host } = await createTestHost(options)
  try {
    const writer = await host.createSession({ key: 'w', preset: 'writer', cwd: root })
    const reader = await host.createSession({ key: 'r', preset: 'reader', cwd: root })
    const after = describedCount()
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(describedCount()).toBe(after)
    expect(await readLiveCompositionSessions(profileDir)).toHaveLength(2)
    await writer.close()
    await reader.close()
  } finally {
    await host.close()
    vi.useRealTimers()
    rmSync(root, { recursive: true, force: true })
  }
}, 90_000)

it('recomputes only the session whose registry changed', async () => {
  const { root, options, profileDir } = liveStatusFixture()
  const { host } = await createTestHost(options)
  try {
    const writer = await host.createSession({ key: 'w', preset: 'writer', cwd: root })
    const reader = await host.createSession({ key: 'r', preset: 'reader', cwd: root })
    const before = await liveSession(profileDir, writer.key)
    const from = describedCount()
    reader.currentTools().add(liveProbe(), { source: 'fixture', trust: 'builtin' })
    expect(await liveTools(profileDir, reader.key)).toContain('live_probe')
    // The writer's cached fragment is published again as it was, without describing its session.
    expect(await liveSession(profileDir, writer.key)).toEqual(before)
    expect(describedKeys(from)).toEqual([reader.key])
    await writer.close()
    await reader.close()
  } finally {
    await host.close()
    rmSync(root, { recursive: true, force: true })
  }
}, 90_000)

it('re-subscribes after a runtime target publication', async () => {
  const { root, options, profileDir } = liveStatusFixture()
  const { host } = await createTestHost(options)
  try {
    const writer = await host.createSession({ key: 'w', preset: 'writer', cwd: root })
    const reader = await host.createSession({ key: 'r', preset: 'reader', cwd: root })
    const tools = reader.currentTools()
    // A Skill publication hands open sessions new registry copies of the published revision.
    expect(
      await host.refreshSkillRow({
        list: () => [],
        read: () => ({ ok: false, code: 'NOT_FOUND' }),
        readFile: () => ({ ok: false, code: 'NOT_FOUND' }),
      }),
    ).toMatchObject({ ok: true })
    expect(reader.currentTools()).not.toBe(tools)
    expect(await liveTools(profileDir, reader.key)).not.toContain('live_probe')
    const from = describedCount()
    reader.currentTools().add(liveProbe(), { source: 'fixture', trust: 'builtin' })
    expect(await liveTools(profileDir, reader.key)).toContain('live_probe')
    expect(describedKeys(from)).toEqual([reader.key])
    await writer.close()
    await reader.close()
  } finally {
    await host.close()
    rmSync(root, { recursive: true, force: true })
  }
}, 90_000)

it('publishes model and tool-filter changes at once', async () => {
  const { root, options, profileDir } = liveStatusFixture()
  const { host } = await createTestHost(options)
  try {
    const reader = await host.createSession({ key: 'r', preset: 'reader', cwd: root })
    const next = JSON.parse(JSON.stringify(host.profile)) as ResolvedProfile
    const route = next.provider.routes?.find((entry: RouteDecl) => entry.route === 'gw')
    const first = route?.models?.[0]
    if (!route || !first) throw new Error('fixture route missing')
    route.models = [...(route.models ?? []), { ...first, id: 'live-model', name: 'live-model' }]
    expect(await host.applyModelProfile(next)).toMatchObject({ ok: true })
    await reader.setModel({ slot: 'primary', route: route.route, model: 'live-model' })
    expect((await liveSession(profileDir, reader.key))?.capabilities?.modelRoutes.value?.primary).toEqual({
      route: route.route,
      model: 'live-model',
    })
    await reader.setToolFilter({ deny: ['read'] })
    const filtered = await liveSession(profileDir, reader.key)
    expect(filtered?.capabilities?.tools.find((tool) => tool.id === 'read')?.enabled).toBe(false)
    expect(filtered?.toolGroups?.flatMap((group) => group.tools)).not.toContain('read')
    await reader.close()
  } finally {
    await host.close()
    rmSync(root, { recursive: true, force: true })
  }
}, 90_000)

it('re-describes a session when its resources are discovered again', async () => {
  const { root, options } = liveStatusFixture()
  const { host } = await createTestHost(options)
  try {
    const reader = await host.createSession({ key: 'r', preset: 'reader', cwd: root })
    const from = describedCount()
    // Discovery normally runs once while the session opens; running it again writes new discovered resources.
    await reader.hooks.sessionStart?.({ reason: 'resume', preset: reader.preset.name, cwd: root })
    await Promise.resolve()
    expect(describedKeys(from)).toEqual([reader.key])
    await reader.close()
  } finally {
    await host.close()
    rmSync(root, { recursive: true, force: true })
  }
}, 90_000)

/** One application with an assistant agent that may delegate to a reader role in its own composition. */
async function roleChildFixture(options: Partial<TestHostOptions> = {}) {
  const vendor = '@fixture/live-role'
  const ref = (name: string) => `${vendor}#${name}`
  const digest = (value: unknown) => createHash('sha256').update(jcs(value)).digest('hex')
  const raw = pluginSourceWith(
    [{ exportName: 'plugin', rowId: 'ext:fixture/live-role', body: "ctx.tools.register(tool('live_read'))" }],
    { vendor },
  )
  const manifestFile = join(raw.snapshot.directory, 'package.json')
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'))
  const bundle = (tools: string[]) => ({
    profile: { tools, toolPolicy: { allow: tools } },
    presets: { role: { name: 'role', extends: 'standard', subagent: { max_depth: 2, max_fan_out: 2 } } },
    launch: { title: { en: 'Reader' }, description: { en: 'Read the evidence' }, preset: 'role' },
  })
  manifest.agnes.bundles = {
    assistant: bundle(['live_read', 'subagent_spawn']),
    reader: bundle(['live_read']),
  }
  const declaration = {
    id: 'live',
    agents: ['assistant', 'reader'].map(ref),
    delegableAgents: [ref('reader')],
  }
  manifest.agnes.application = declaration
  writeFileSync(manifestFile, JSON.stringify(manifest))
  // Role tool bindings hash TypeBox schemas, as a published package's tools have.
  const entry = join(raw.snapshot.directory, 'index.js')
  writeFileSync(
    entry,
    `import { Type } from ${JSON.stringify(import.meta.resolve('@sinclair/typebox'))}\n${readFileSync(
      entry,
      'utf8',
    ).replace(
      "parameters: { type: 'object', properties: {}, additionalProperties: false }",
      'parameters: Type.Object({}, { additionalProperties: false })',
    )}`,
  )
  const source = {
    ...raw,
    snapshot: { ...raw.snapshot, treeIntegrity: hashDirectory(raw.snapshot.directory, { exclude: [] }) },
  }
  const fixture = await pluginHost(source, {
    disableSessionTitle: true,
    treeBudgetCredits: 100,
    provider: (profile) =>
      new ScriptedProvider({
        models: profile.provider.routes?.flatMap((route) => route.models ?? []) ?? [],
        scripts: [
          () => [
            { type: 'text_delta', delta: 'done' },
            { type: 'done', reason: 'stop' },
          ],
        ],
      }),
    ...options,
  })
  await fixture.host.applyRuntimeTarget(
    targetOf([
      ...fixture.host.extensionRows.current(),
      pluginRow('ext:fixture/live-role', 'plugin', false, { vendor }),
    ]),
  )
  const profileDir = join(fixture.dataDir, 'profiles', 'local-dev')
  const body = {
    packageId: vendor,
    version: '2.3.4',
    integrity: source.snapshot.integrity,
    source: { type: 'file' as const, ref: `file:${raw.snapshot.directory.split(sep).join('/')}` },
    signature: 'unverified' as const,
    declaration,
    declarationDigest: digest(declaration),
    dependencies: [],
    replacedRoles: [],
    dependencyDiff: {},
    assets: {},
    scope: 'fixture',
    recovery: 'fixture',
    warning: 'fixture',
  }
  const preview: ApplicationPreview = { ...body, consentDigest: digest(body) }
  await createConfigurationService({ home: fixture.dataDir, profile: 'local-dev', profileDir })
    .saveApplication!({
    revision: 0,
    selection: {
      packageId: vendor,
      applicationId: declaration.id,
      integrity: source.snapshot.integrity,
      declarationDigest: preview.declarationDigest,
      consentDigest: preview.consentDigest,
      bindingDigest: digest({}),
      consentSnapshot: preview,
    },
  })
  return { ...fixture, ref, profileDir }
}

it('role child sessions appear and disappear without a timer', async () => {
  // Intervals never run here, so a periodic publisher could not show the child.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  const f = await roleChildFixture()
  try {
    const parent = await f.host.createSession({ key: 'parent', cwd: f.dataDir, agent: f.ref('assistant') })
    expect(await liveKeys(f.profileDir)).toEqual([parent.key])
    const child = await parent.d.children.createWithKind!('spawn', {
      parent: parent.key,
      cwd: f.dataDir,
      input: 'Inspect',
      resident: true,
      role: f.ref('reader'),
    })
    expect(await liveKeys(f.profileDir)).toEqual([child.key, parent.key].sort())
    await f.host.kernel.get(child.key)?.close()
    expect(await liveKeys(f.profileDir)).toEqual([parent.key])
    await parent.close()
  } finally {
    await f.host.close()
    vi.useRealTimers()
  }
}, 90_000)

it('follows a role child to the registries its Host binds after opening it', async () => {
  const f = await roleChildFixture()
  try {
    const parent = await f.host.createSession({ key: 'parent', cwd: f.dataDir, agent: f.ref('assistant') })
    const child = await parent.d.children.createWithKind!('spawn', {
      parent: parent.key,
      cwd: f.dataDir,
      input: 'Inspect',
      resident: true,
      role: f.ref('reader'),
    })
    const session = f.host.kernel.get(child.key)
    if (!session) throw new Error('role child is not open')
    expect(new RuntimeGenerationSnapshotStore(f.profileDir).session(child.key)?.loop).toEqual(session.loop)
    // The child was announced before its Host bound its runtime registries; this one is the bound one.
    session.currentTools().add(liveProbe(), { source: 'fixture', trust: 'builtin' })
    const expected = f.host.compositionSessions?.().find((entry) => entry.sessionKey === child.key)
    expect(JSON.stringify(expected)).toContain('live_probe')
    expect(await liveSession(f.profileDir, child.key)).toEqual(JSON.parse(JSON.stringify(expected)))
    await session.close()
    await parent.close()
  } finally {
    await f.host.close()
  }
}, 90_000)

it('counts a role container idle from its child closing, not from the container opening', async () => {
  const idleMs = 60_000
  let created = 0
  let disposed = 0
  const f = await roleChildFixture({
    limits: { 'worker.generation_idle_close_ms': idleMs },
    provider: (profile) => {
      created++
      return new ScriptedProvider({
        models: profile.provider.routes?.flatMap((route) => route.models ?? []) ?? [],
        scripts: [],
      })
    },
    onSeamClose: () => {
      disposed++
    },
  })
  // Wall time moves only by hand here, and each instant is collected explicitly.
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() })
  try {
    const parent = await f.host.createSession({ key: 'parent', cwd: f.dataDir, agent: f.ref('assistant') })
    const before = created - disposed
    const child = await parent.d.children.createWithKind!('spawn', {
      parent: parent.key,
      cwd: f.dataDir,
      input: 'Inspect',
      resident: true,
      role: f.ref('reader'),
    })
    const opened = created - disposed
    expect(opened).toBeGreaterThan(before)
    // The child works for most of an idle period after its container opened, then closes.
    vi.setSystemTime(Date.now() + idleMs - 1000)
    await f.host.kernel.get(child.key)?.close()
    const closedAt = Date.now()
    vi.setSystemTime(closedAt + idleMs - 1)
    await f.host.collectPluginGenerations!()
    expect(created - disposed).toBe(opened)
    vi.setSystemTime(closedAt + idleMs)
    await f.host.collectPluginGenerations!()
    expect(created - disposed).toBe(before)
    await parent.close()
  } finally {
    await f.host.close()
    vi.useRealTimers()
  }
}, 90_000)

it('collects a container opened without a session', async () => {
  let created = 0
  let disposed = 0
  let peak = 0
  const f = await roleChildFixture({
    limits: { 'worker.generation_idle_close_ms': 0 },
    provider: (profile) => {
      peak = Math.max(peak, ++created - disposed)
      return new ScriptedProvider({
        models: profile.provider.routes?.flatMap((route) => route.models ?? []) ?? [],
        scripts: [],
      })
    },
    onSeamClose: () => {
      disposed++
    },
  })
  try {
    const baseline = created - disposed
    peak = baseline
    // Agent review opens the role's composition and never opens a session in it.
    expect(await f.host.resolveAgent!(f.ref('reader'))).toBeDefined()
    expect(peak).toBeGreaterThan(baseline)
    await vi.waitFor(() => expect(created - disposed).toBe(baseline), { timeout: 5000 })
  } finally {
    await f.host.close()
  }
}, 90_000)

it('hibernate, collect, reopen', async () => {
  const { root, options, profileDir } = liveStatusFixture()
  const idleMs = 60_000
  let created = 0
  let disposed = 0
  const { host } = await createTestHost({
    ...options,
    limits: { 'worker.generation_idle_close_ms': idleMs },
    provider: (profile) => {
      created++
      return options.provider(profile)
    },
    onSeamClose: () => {
      disposed++
    },
  })
  // Wall time moves only by hand here, and each instant is collected explicitly.
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() })
  try {
    const baseline = created - disposed
    const writer = await host.createSession({ key: 'w', preset: 'writer', cwd: root })
    const opened = created - disposed
    expect(opened).toBeGreaterThan(baseline)
    vi.setSystemTime(Date.now() + 2 * idleMs)
    // The worker hibernates an idle session by closing it; its container outlives it by the idle period.
    await writer.close()
    const closedAt = Date.now()
    expect(await liveKeys(profileDir)).toEqual([])
    vi.setSystemTime(closedAt + idleMs - 1)
    await host.collectPluginGenerations!()
    expect(created - disposed).toBe(opened)
    // Waking inside the window reuses the container, which then stays while its session is open.
    const woken = await host.createSession({ key: 'w', cwd: root })
    expect(created - disposed).toBe(opened)
    vi.setSystemTime(closedAt + idleMs)
    await host.collectPluginGenerations!()
    expect(created - disposed).toBe(opened)
    await woken.close()
    vi.setSystemTime(Date.now() + idleMs)
    await host.collectPluginGenerations!()
    expect(created - disposed).toBe(baseline)
    const reopened = await host.createSession({ key: 'w', cwd: root })
    expect(reopened.pluginGenerationId).toBe(writer.pluginGenerationId)
    expect(await liveKeys(profileDir)).toEqual([reopened.key])
    await reopened.close()
  } finally {
    await host.close()
    vi.useRealTimers()
    rmSync(root, { recursive: true, force: true })
  }
}, 90_000)

it('starts the idle period of an emptied container even when another description fails', async () => {
  const { root, options } = liveStatusFixture()
  let created = 0
  let disposed = 0
  const { host } = await createTestHost({
    ...options,
    limits: { 'worker.generation_idle_close_ms': 0 },
    provider: (profile) => {
      created++
      return options.provider(profile)
    },
    onSeamClose: () => {
      disposed++
    },
  })
  try {
    const reader = await host.createSession({ key: 'r', preset: 'reader', cwd: root })
    const before = created - disposed
    const writer = await host.createSession({ key: 'w', preset: 'writer', cwd: root })
    expect(created - disposed).toBeGreaterThan(before)
    // The reader stays dirty and fails first in every later flush, including the writer's close.
    failingDescriptions.add(reader.key)
    reader.currentTools().add(liveProbe(), { source: 'fixture', trust: 'builtin' })
    await writer.close()
    await vi.waitFor(() => expect(created - disposed).toBe(before), { timeout: 5000 })
    failingDescriptions.clear()
    await reader.close()
  } finally {
    failingDescriptions.clear()
    await host.close()
    rmSync(root, { recursive: true, force: true })
  }
}, 90_000)

it('publishes the other sessions while one description keeps failing', async () => {
  const { root, options, profileDir } = liveStatusFixture()
  const { host } = await createTestHost(options)
  try {
    const writer = await host.createSession({ key: 'w', preset: 'writer', cwd: root })
    const reader = await host.createSession({ key: 'r', preset: 'reader', cwd: root })
    const before = await liveSession(profileDir, reader.key)
    expect(before).toBeDefined()
    // The reader is marked first, so its failing description comes first in every later flush.
    failingDescriptions.add(reader.key)
    reader.currentTools().add(liveProbe(), { source: 'fixture', trust: 'builtin' })
    await writer.setToolFilter({ deny: ['write'] })
    expect(await liveTools(profileDir, writer.key)).not.toContain('write')
    // The reader keeps its last published description.
    expect(await liveSession(profileDir, reader.key)).toEqual(before)
    await writer.close()
    expect(await liveKeys(profileDir)).toEqual([reader.key])
    // The failed session is described again with the next change.
    failingDescriptions.clear()
    await reader.setToolFilter({ deny: ['read'] })
    expect(await liveTools(profileDir, reader.key)).toContain('live_probe')
    await reader.close()
  } finally {
    failingDescriptions.clear()
    await host.close()
    rmSync(root, { recursive: true, force: true })
  }
}, 90_000)

it('keeps a session listed until its close completes, through a reverted retirement claim', async () => {
  const { root, options, profileDir } = liveStatusFixture()
  const { host } = await createTestHost(options)
  try {
    const writer = await host.createSession({ key: 'w', preset: 'writer', cwd: root })
    const reader = await host.createSession({ key: 'r', preset: 'reader', cwd: root })
    // Idle-child retirement claims the session and reverts the claim when it loses its state CAS.
    const release = reader.claimIdleRetirement()
    if (!release) throw new Error('the idle session could not be claimed')
    expect(reader.closingOrClosed).toBe(true)
    // A flush inside that window must not drop the reader.
    await writer.setToolFilter({ deny: ['write'] })
    expect(await liveKeys(profileDir)).toEqual([reader.key, writer.key])
    release()
    // Its registries are still followed after the claim reverted.
    reader.currentTools().add(liveProbe(), { source: 'fixture', trust: 'builtin' })
    expect(await liveTools(profileDir, reader.key)).toContain('live_probe')
    await reader.close()
    expect(await liveKeys(profileDir)).toEqual([writer.key])
    await writer.close()
    expect(await liveKeys(profileDir)).toEqual([])
  } finally {
    await host.close()
    rmSync(root, { recursive: true, force: true })
  }
}, 90_000)

it('describes the session again after a preset switch fails', async () => {
  const { root, options } = liveStatusFixture()
  const { host } = await createTestHost(options)
  try {
    const reader = await host.createSession({ key: 'r', preset: 'reader', cwd: root })
    // Core assigns the preset and rebinds registries before awaits that can reject, and then
    // announces nothing.
    const failing = vi.spyOn(reader, 'setPreset').mockRejectedValue(new Error('revocation failed'))
    const from = describedCount()
    await expect(host.setSessionPreset(reader.key, 'reader')).rejects.toThrow('revocation failed')
    await Promise.resolve()
    expect(describedKeys(from)).toEqual([reader.key])
    failing.mockRestore()
    await reader.close()
  } finally {
    await host.close()
    rmSync(root, { recursive: true, force: true })
  }
}, 90_000)

it('does not describe a session again when tool_describe loads a deferred tool', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agnes-live-disclosure-'))
  const unbind = bindMcpResourceServer(
    'allowed',
    {
      id: 'allowed',
      supportsResources: true,
      listResources: async () => ({ resources: [{ name: 'allowed', uri: 'fixture://allowed' }] }),
    } as McpConnection,
    { id: 'allowed', transport: 'stdio', cmd: ['fixture'], defer: false },
  )
  const { host } = await createTestHost({
    dataDir: root,
    disableSessionTitle: true,
    packageDirs: { '@agnes/base': fileURLToPath(new URL('../../../base', import.meta.url)) },
    profileInputs: { user: { name: 'local-dev', composition: { mcp: ['mcp/allowed'] } } },
    script: [
      [
        {
          type: 'toolcall_end' as const,
          via: 'native' as const,
          call: { toolUseId: '', name: 'tool_describe', args: { name: 'list_mcp_resources' }, ordinal: 0 },
        },
        { type: 'done' as const, reason: 'toolUse' as const },
      ],
      [{ type: 'text_delta', delta: 'done' }],
    ],
  })
  try {
    host.kernel.resources.register(
      { id: 'mcp/allowed', kind: 'mcp', name: 'allowed', description: 'fixture' },
      { source: 'agnes/fixture', trust: 'builtin' },
    )
    const session = await host.createSession({ key: 'disclosure', cwd: root })
    const from = describedCount()
    await session.enqueue('next-turn', {
      actor: session.d.actor,
      content: [{ type: 'text', text: 'load the resource tool' }],
    })
    await session.run({ until: 'turn-end', signal: new AbortController().signal })
    // Loading is session-level: the tool is disclosed to this session's next model requests only.
    expect(
      (await session.scan({ type: 'x/core/tool-disclosed', toSeq: session.lastSeq })).map((row) => row.data),
    ).toEqual([{ name: 'list_mcp_resources' }])
    await Promise.resolve()
    expect(describedKeys(from)).toEqual([])
    await session.close()
  } finally {
    unbind()
    await host.close()
    rmSync(root, { recursive: true, force: true })
  }
}, 90_000)

it('describes every open session exactly once after one Skills publication', async () => {
  const { root, options } = liveStatusFixture()
  const { host } = await createTestHost(options)
  try {
    const writer = await host.createSession({ key: 'w', preset: 'writer', cwd: root })
    const reader = await host.createSession({ key: 'r', preset: 'reader', cwd: root })
    const from = describedCount()
    expect(
      await host.refreshSkillRow({
        list: () => [],
        read: () => ({ ok: false, code: 'NOT_FOUND' }),
        readFile: () => ({ ok: false, code: 'NOT_FOUND' }),
      }),
    ).toMatchObject({ ok: true })
    await Promise.resolve()
    expect(describedKeys(from).sort()).toEqual([reader.key, writer.key])
    await writer.close()
    await reader.close()
  } finally {
    await host.close()
    rmSync(root, { recursive: true, force: true })
  }
}, 90_000)

it('a failed write is retried on the next change', async () => {
  const { root, options, profileDir } = liveStatusFixture()
  const { host } = await createTestHost(options)
  try {
    const writer = await host.createSession({ key: 'w', preset: 'writer', cwd: root })
    const reader = await host.createSession({ key: 'r', preset: 'reader', cwd: root })
    liveWrites.failures = 1
    // The publication fails; the session change itself succeeds and the file keeps the earlier state.
    await reader.setToolFilter({ deny: ['read'] })
    expect(liveWrites.failures).toBe(0)
    expect(await liveTools(profileDir, reader.key)).toContain('read')
    await writer.setToolFilter({ deny: ['write'] })
    expect(await liveTools(profileDir, reader.key)).not.toContain('read')
    expect(await liveTools(profileDir, writer.key)).not.toContain('write')
    await writer.close()
    await reader.close()
  } finally {
    liveWrites.failures = 0
    await host.close()
    rmSync(root, { recursive: true, force: true })
  }
}, 90_000)

it('admits hot-installed, updated, and disabled package sharedTools on new ordinary sessions while preserving existing pins', async () => {
  const vendor = 'acme/suite'
  const makeSuiteSource = (snapshotId: string, sharedTools: readonly string[], body: string) => {
    const base = pluginSourceWith([{ exportName: 'plugin', rowId: `ext:${vendor}`, body }], {
      vendor,
      snapshotId,
    })
    const file = join(base.snapshot.directory, 'package.json')
    const manifest = JSON.parse(readFileSync(file, 'utf8'))
    manifest.agnes.bundles = { specialist: {} }
    manifest.agnes.sharedTools = [...sharedTools]
    writeFileSync(file, JSON.stringify(manifest))
    return {
      ...base,
      enabled: true,
      snapshot: {
        ...base.snapshot,
        treeIntegrity: hashDirectory(base.snapshot.directory, { exclude: [] }),
        sharedTools: [...sharedTools],
      },
    }
  }

  const snap1 = `sha256-${'1'.repeat(64)}`
  const snap2 = `sha256-${'2'.repeat(64)}`
  const v1 = makeSuiteSource(
    snap1,
    ['suite_shared'],
    "ctx.tools.register(tool('suite_shared')); ctx.tools.register(tool('suite_exclusive'))",
  )
  const v2 = makeSuiteSource(
    snap2,
    ['suite_shared_v2'],
    "ctx.tools.register(tool('suite_shared_v2')); ctx.tools.register(tool('suite_exclusive'))",
  )
  let available: RuntimePluginSnapshot[] = []
  const fixture = await pluginHost([], {
    script: [],
    disableSessionTitle: true,
    extensionLoader: createLoader({ cacheDir: scratch(), hostRoot: process.cwd(), agnesVersion: '0.0.0' }),
    runtimePluginCatalogue: [],
    runtimePluginSources: async () => available,
  })
  const dataDir = fixture.dataDir
  const profileDir = join(dataDir, 'profiles', 'local-dev')
  const suiteRow = (snapshotId: string, disabled = false) =>
    createPluginRow({
      ...pluginRow(`ext:${vendor}`, 'plugin', disabled, { vendor, snapshotId }),
      snapshotDigest: `sha256-${'8'.repeat(64)}`,
      exportName: 'plugin',
      inject: ['hooks', 'eventLog', 'self', 'tools'],
    })

  try {
    available = [v1]
    expect((await fixture.host.applyRuntimeTarget(targetOf([suiteRow(snap1)]))).ok).toBe(true)

    const ordinary = await fixture.host.createSession({ key: 'ordinary-v1', cwd: dataDir })
    expect(ordinary.currentTools().resolve('suite_shared')).toBeDefined()
    expect(ordinary.currentTools().resolve('suite_exclusive')).toBeUndefined()
    const invokeResult = await ordinary
      .currentTools()
      .resolve('suite_shared')!
      .execute({}, {
        session: { key: ordinary.key, lane: ordinary.lane, workspaceRoot: ordinary.workspaceRoot },
        signal: new AbortController().signal,
      } as ToolContext)
    expect(invokeResult).toMatchObject({ content: [{ type: 'text', text: 'suite_shared' }] })
    expect(
      fixture.host.compositionSessions?.().find((session) => session.sessionKey === ordinary.key)?.toolGroups,
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          packageId: vendor,
          reason: 'enabled-plugin',
          bundles: [],
          tools: ['suite_shared'],
        }),
      ]),
    )
    const store = new CompositionSessionStore(profileDir)
    expect(store.read(ordinary.key)?.tree.toolScope?.sharedTools).toEqual({ [vendor]: ['suite_shared'] })

    const dedicated = await fixture.host.createSession({
      key: 'dedicated-v1',
      cwd: dataDir,
      bundles: [`${vendor}#specialist`],
    })
    expect(dedicated.currentTools().resolve('suite_shared')).toBeDefined()
    expect(dedicated.currentTools().resolve('suite_exclusive')).toBeDefined()
    expect(
      fixture.host.compositionSessions?.().find((session) => session.sessionKey === dedicated.key)
        ?.toolGroups,
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          packageId: vendor,
          reason: 'bundle',
          bundles: [`${vendor}#specialist`],
          tools: expect.arrayContaining(['suite_shared', 'suite_exclusive']),
        }),
      ]),
    )

    available = [v2]
    expect((await fixture.host.applyRuntimeTarget(targetOf([suiteRow(snap2)]))).ok).toBe(true)
    const ordinaryV2 = await fixture.host.createSession({ key: 'ordinary-v2', cwd: dataDir })
    expect(ordinaryV2.currentTools().resolve('suite_shared_v2')).toBeDefined()
    expect(ordinaryV2.currentTools().resolve('suite_shared')).toBeUndefined()
    expect(ordinaryV2.currentTools().resolve('suite_exclusive')).toBeUndefined()
    expect(store.read(ordinaryV2.key)?.tree.toolScope?.sharedTools).toEqual({ [vendor]: ['suite_shared_v2'] })
    expect(ordinary.currentTools().resolve('suite_shared')).toBeDefined()
    expect(store.read(ordinary.key)?.tree.toolScope?.sharedTools).toEqual({ [vendor]: ['suite_shared'] })

    available = []
    expect((await fixture.host.applyRuntimeTarget(targetOf([suiteRow(snap2, true)]))).ok).toBe(true)
    const ordinaryAfterDisable = await fixture.host.createSession({ key: 'ordinary-disabled', cwd: dataDir })
    expect(ordinaryAfterDisable.currentTools().resolve('suite_shared')).toBeUndefined()
    expect(ordinaryAfterDisable.currentTools().resolve('suite_shared_v2')).toBeUndefined()
    expect(store.read(ordinaryAfterDisable.key)?.tree.toolScope?.sharedTools).toBeUndefined()
    expect(ordinary.currentTools().resolve('suite_shared')).toBeDefined()

    await ordinaryAfterDisable.close()
    await ordinaryV2.close()
    await dedicated.close()
    await ordinary.close()
  } finally {
    await fixture.host.close()
  }
}, 90_000)
