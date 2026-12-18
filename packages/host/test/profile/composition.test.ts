import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { fakeModel, ScriptedProvider } from '@agnes/ai/testkit'
import { mcpStablePrefix } from '@agnes/extension-api/mcp-naming'
import { agentSelection } from '@agnes/host-common/profile/agent'
import {
  applyBundleCatalogRefresh,
  assertCompositionCompatible,
  type CompositionCatalog,
  checkCompositionPatch,
  checkResolvedCompositionSelection,
  collectSwitchableBundlePresets,
  compositionDump,
  expandBundles,
  parsePackageBundles,
  presetCompositionPatch,
  resolveComposition,
  validateComposition,
} from '@agnes/host-common/profile/composition'
import { resolveProfile } from '@agnes/host-common/profile/resolve'
import { createPlatform } from '@agnes/host-infrastructure/adapters/platform'
import { CompositionSessionStore } from '@agnes/host-providers/profile/composition-state'
import { buildCompleteRuntimeTarget } from '@agnes/host-providers/runtime-target-builder'
import { hashDirectory, type RuntimePluginSnapshot } from '@agnes/package-manager'
import { createPluginRow } from '@agnes/plugin-runtime/host'
import {
  SessionCapabilitySet,
  validateAgainst,
  validatePreset,
  validateProfileManifest,
  validateResolvedProfile,
} from '@agnes/protocol'
import { afterEach, expect, it } from 'vitest'
import { selectGenerationSources } from '../../src/runtime/generation/packages.js'
import { createCompositionAdmin, readBundleSelection } from '../../src/runtime/profile/bundle-selection.js'
import {
  compositionAllowsTool,
  profileForComposition,
  projectCompositionRows,
} from '../../src/runtime/profile/composition-selection.js'
import { sessionBundleCatalog } from '../../src/runtime/profile/session-bundle-presets.js'
import {
  capabilityEnabled,
  resolveSessionCapabilities,
} from '../../src/runtime/profile/session-capabilities.js'
import { createTestHost } from '../../testkit/index.js'
import {
  pluginHost,
  pluginRow,
  pluginSource,
  pluginSourceWith,
  scratch,
  targetOf,
} from '../assemble/plugin-extension-fixture.js'

const env = {
  platform: { os: 'linux' as const, arch: 'x64', capabilities: {} },
  agnesVersion: '1.4.0',
  now: '2026-10-07',
  homeDir: '/synthetic/home',
}
const catalog = parsePackageBundles('acme/research', {
  base: {
    profile: {
      toolPolicy: { readOnly: true, deny: ['remove'] },
      plugins: { 'tool:lookup': { config: { token: 'synthetic-secret' } } },
    },
  },
  research: {
    extends: ['acme/research#base'],
    profile: {
      providers: {
        loop: { provider: 'example.dag', version: '1.0.0' },
        compaction: { provider: 'sliding-window' },
      },
    },
    presets: { research: { name: 'research', extends: 'standard', composition: { tools: ['lookup'] } } },
  },
})
const runtime: CompositionCatalog = {
  loops: [{ id: 'example.dag', version: '1.0.0', sourcePackage: 'acme/loop', capabilities: ['compaction'] }],
  persistenceProviders: [{ id: 'sqlite' }],
  sandboxProviders: [{ id: 'local' }],
  modelAdapters: [],
  compactionEngines: [{ id: 'sliding-window', version: '1.0.0', sourcePackage: 'acme/engine' }],
  tools: ['lookup', 'remove'],
}
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const capabilityCases: [
  string,
  { bundles?: string[] },
  NonNullable<Parameters<typeof resolveComposition>[1]>,
  string[],
  string,
][] = [
  ['default', {}, {}, ['read', 'write'], 'default'],
  ['bundle', { bundles: ['acme/cap#reader'] }, {}, ['read', 'owned'], 'profile'],
  ['preset', {}, { preset: { name: 'standard', composition: { tools: ['write'] } } }, ['write'], 'preset'],
  ['admin default', {}, { admin: { composition: { tools: ['write'] } } }, ['write'], 'admin'],
  [
    'explicit session',
    {},
    { admin: { composition: { tools: ['write'] } }, session: { tools: ['read'] } },
    ['read'],
    'session',
  ],
  [
    'legacy session',
    {},
    { session: { tools: ['read'], toolPolicy: { readOnly: true } } },
    ['read', 'write'],
    'session',
  ],
  ['cold resume', { bundles: ['acme/cap#reader'] }, {}, ['read', 'owned'], 'profile'],
  ['hot reload', { bundles: ['acme/cap#reader'] }, {}, ['read', 'owned'], 'profile'],
]
it.each(capabilityCases)(
  'resolves %s capabilities with immutable, safe provenance',
  async (mode, user, layers, names, layer) => {
    const bundles = parsePackageBundles('acme/cap', {
      reader: {
        profile: {
          tools: ['read', 'owned'],
          mcp: ['mcp/one'],
          skills: ['reader'],
          uiModules: ['panel'],
          plugins: { 'tool:blocked': { enabled: false } },
          toolPolicy: { readOnly: true },
        },
      },
    })
    const profile = await resolveProfile(
      { builtin: 'local-dev', bundleCatalog: bundles, user: { name: 'local-dev', ...user } },
      env,
    )
    const tree = resolveComposition(profile, layers)
    const pinned = mode === 'cold resume' || mode === 'hot reload'
    const result = resolveSessionCapabilities({
      // A changed deployment must not replace a durable composition on resume/reload.
      profile: pinned ? { ...profile, composition: { tools: ['write'] } } : profile,
      composition: tree,
      routes: { primary: { route: 'fixture', model: 'synthetic-model' } },
      preset: { name: 'standard' },
      pin: {
        legacy: mode === 'legacy session',
        ...(pinned ? { generationId: 'original', loop: { id: 'agnes.default', version: '1.0.0' } } : {}),
      },
      installed: {
        plugins: [
          { id: 'tool:blocked', enabled: true },
          { id: 'tool:active', enabled: true },
        ],
        tools: [
          { name: 'computer_use', readOnly: true, requiresImageInput: true },
          { name: 'read', readOnly: true },
          { name: 'write', readOnly: false },
          { name: 'owned', readOnly: true, packageId: 'acme/cap' },
        ],
        childEngines: ['in-process', 'external'],
        modelAdapters: ['scripted'],
        uiModules: [{ id: 'panel', slots: ['sidebar'] }, { id: 'other' }],
      },
      computerUseAllowed: false,
      childAllowlist: { providers: ['in-process'], models: ['child-model'] },
      live: {
        mcp: [{ id: 'one' }, { id: 'two' }],
        skills:
          mode === 'hot reload' ? [{ id: 'new', name: 'writer' }] : [{ id: 'skill/read', name: 'reader' }],
      },
    })
    expect(result.tools.filter((item) => item.enabled).map((item) => item.id)).toEqual(names)
    expect(result.tools.find((item) => item.id === names[0])?.reasons).toContainEqual({
      rule: 'tool-selection',
      source: mode === 'legacy session' ? { layer: 'session', name: 'legacy-binding' } : tree.sources.tools,
    })
    expect(tree.sources.tools?.layer).toBe(layer)
    expect(result.tools.find((item) => item.id === 'owned')?.enabled).toBe(names.includes('owned'))
    expect(result.tools.find((item) => item.id === 'computer_use')).toMatchObject({
      enabled: false,
      reasons: expect.arrayContaining([
        { rule: 'model-input', source: { layer: 'session', name: 'primary-model' } },
      ]),
    })
    expect(capabilityEnabled(result.plugins, 'tool:blocked')).toBe(!user.bundles)
    expect(capabilityEnabled(result.plugins, 'tool:active')).toBe(true)
    if (user.bundles)
      expect(result.plugins.find((item) => item.id === 'tool:blocked')?.reasons).toEqual([
        { rule: 'plugin-enabled', source: { layer: 'profile', name: 'acme/cap#reader' } },
      ])
    expect(capabilityEnabled(result.childEngines, 'external')).toBe(false)
    expect(result.childEngines.find((item) => item.id === 'external')?.reasons[0]?.rule).toBe(
      'child-provider-allowlist',
    )
    expect(result.sandbox).toMatchObject({ provider: 'local', onUnavailable: 'deny' })
    expect(result.permissions).toMatchObject({
      preset: 'standard',
      policy: 'default',
      toolRuntime: 'default',
    })
    expect(result.modelRoutes.value?.primary.route).toBeDefined()
    expect(result.loop.value).toEqual({ id: 'agnes.default', version: '1.0.0' })
    if (pinned) {
      expect(result.codePin.generationId).toBe('original')
      expect(result.loop.source).toEqual({ layer: 'session', name: 'code-pin' })
    }
    if (user.bundles) {
      expect(result.mcp.filter((item) => item.enabled).map((item) => item.id)).toEqual(['one'])
      expect(result.mcp.map((item) => item.id)).toEqual(['one', 'two'])
      expect(result.uiModules.filter((item) => item.enabled).map((item) => item.id)).toEqual(['panel'])
    }
    if (mode === 'hot reload')
      expect(result.skills.find((item) => item.id === 'reader')).toMatchObject({
        enabled: false,
        reasons: [{ rule: 'resource-unavailable', source: { layer: 'session', name: 'live-resources' } }],
      })
    expect(validateAgainst(SessionCapabilitySet, result).ok).toBe(true)
    expect(Object.isFrozen(result)).toBe(true)
    expect(Object.isFrozen(result.tools[0]?.reasons[0]?.source)).toBe(true)
    expect(Reflect.set(result.tools[0]!, 'enabled', false)).toBe(false)
    expect(JSON.stringify(result)).not.toContain('synthetic-secret')
  },
)

it('resolves inherited bundles, preset/admin/session precedence and safe dumps', async () => {
  const profile = await resolveProfile(
    {
      builtin: 'local-dev',
      bundleCatalog: catalog,
      user: { name: 'local-dev', bundles: ['acme/research#research'] },
    },
    env,
  )
  expect(sessionBundleCatalog(profile, {})).toEqual(catalog)
  expect(sessionBundleCatalog(profile, {}, new Set(['acme/research']))).toEqual({})
  const installed = {
    ...profile,
    packages: [
      ...profile.packages,
      { ...profile.packages[0]!, id: 'acme/research', trust: 'trusted' as const },
    ],
  }
  expect(sessionBundleCatalog(installed, {})).toEqual({})
  expect(sessionBundleCatalog(installed, catalog)).toEqual(catalog)
  expect(
    resolveComposition({
      ...profile,
      bundles: [],
      composition: {},
      loop: { id: 'agnes.default', version: '1.0.0' },
    }).toolScope?.activePackages,
  ).toEqual([])
  expect(
    resolveComposition(
      { ...profile, bundles: [], composition: {}, loop: { id: 'agnes.default', version: '1.0.0' } },
      {
        session: { providers: { loop: { provider: 'example.dag', version: '1.0.0' } } },
      },
    ).toolScope?.activePackages,
  ).toEqual(['acme/research'])
  const defaultLoop = { id: 'agnes.default', version: '1.0.0' }
  expect(
    resolveComposition({
      ...profile,
      bundles: [],
      composition: {},
      loop: defaultLoop,
      bundleCatalog: {
        ...catalog,
        ...parsePackageBundles('acme/shared-default', {
          demo: {
            profile: { providers: { loop: { provider: defaultLoop.id, version: defaultLoop.version } } },
          },
        }),
      },
    }).toolScope?.activePackages,
  ).toEqual([])
  expect(profile.bundlePresets?.research?.name).toBe('research')
  expect(profile.presets.allowed).toContain('research')
  const tree = resolveComposition(profile, {
    preset: profile.bundlePresets!.research!,
    catalog: runtime,
    admin: { composition: { toolPolicy: { deny: [] } } },
    session: { toolPolicy: { allow: ['lookup'] } },
    rows: [{ id: 'tool:lookup', packageId: 'acme/tools', enabled: true }],
  })
  expect(tree.selection.toolPolicy).toEqual({ readOnly: true, allow: ['lookup'], deny: [] })
  expect(tree.sources['loop']).toEqual({ layer: 'profile', name: 'acme/research#research' })
  expect(tree.sources['tools']!.layer).toBe('preset')
  expect(tree.sources['toolPolicy.deny']!.layer).toBe('admin')
  expect(tree.sources['toolPolicy.allow']!.layer).toBe('session')
  expect(tree.sources['plugins.tool:lookup.config']!.name).toBe('acme/research#base')
  expect(JSON.stringify(compositionDump(tree))).not.toContain('synthetic-secret')
  expect(tree.hash).toBe(
    resolveComposition(profile, {
      preset: profile.bundlePresets!.research!,
      catalog: runtime,
      admin: { composition: { toolPolicy: { deny: [] } } },
      session: { toolPolicy: { allow: ['lookup'] } },
      rows: [{ id: 'tool:lookup', packageId: 'acme/tools', enabled: true }],
    }).hash,
  )
})

it('fails closed for cycles, unknown bundles, registrations and missing capabilities', () => {
  expect(() => expandBundles(['missing#base'], catalog)).toThrow('unknown bundle')
  const cyclic = parsePackageBundles('acme/cycle', {
    one: { extends: ['acme/cycle#two'] },
    two: { extends: ['acme/cycle#one'] },
  })
  expect(() => expandBundles(['acme/cycle#one'], cyclic)).toThrow('cycle')
  expect(() =>
    validateComposition({ loop: { id: 'example.dag', version: '1.0.0' }, compaction: null }, runtime),
  ).toThrow('requires compaction')
  expect(() => validateComposition({ loop: { id: 'missing', version: '1' } }, runtime)).toThrow(
    'unknown loop',
  )
  expect(() => validateComposition({ modelAdapters: ['missing'] }, runtime)).toThrow('unknown model adapter')
  expect(() => validateComposition({ sandbox: { provider: 'missing' } }, runtime)).toThrow('unknown sandbox')
  expect(() => validateComposition({ tools: ['missing'] }, runtime)).toThrow('unknown tool')
})

it('rejects executable, malformed and dangerous patches before reading their fields', () => {
  const pinned = {
    loop: { id: 'echo', version: '1.0.0' },
    compaction: { engine: 'default' },
    modelAdapters: ['chat'],
  }
  expect(checkResolvedCompositionSelection(pinned)).toEqual(pinned)
  expect(checkResolvedCompositionSelection({ compaction: null })).toEqual({ compaction: null })
  expect(() => checkResolvedCompositionSelection({ modelAdapters: 'chat' })).toThrow()
  expect(() => checkResolvedCompositionSelection({ loop: { provider: 'echo', version: '1.0.0' } })).toThrow()
  expect(() => checkCompositionPatch({ toolPolicy: { readOnly: 'yes' } })).toThrow('toolPolicy')
  expect(() => checkCompositionPatch({ tools: ['lookup', 'lookup'] })).toThrow('tools')
  for (const old of [
    { loop: { id: 'echo', version: '1.0.0' } },
    { compaction: { engine: 'default' } },
    { modelAdapters: ['echo'] },
    { providers: { 'model-adapter': { provider: ['echo', 'echo'] } } },
    { providers: { 'tool-policy': { provider: 'read-only' } } },
    // The provider kinds are selected in providers.<kind>, never as patch keys of their own.
    { loop: { provider: 'echo', version: '1.0.0' } },
    { 'model-adapter': { provider: ['chat'] } },
    { persistence: { provider: 'sqlite' } },
  ])
    expect(() => checkCompositionPatch(old)).toThrow()
  expect(() => checkCompositionPatch({ loop: { provider: 'echo', version: '1.0.0' } })).toThrow(
    'providers.loop',
  )
  expect(
    checkCompositionPatch({ providers: { 'model-adapter': { provider: ['chat', 'messages'] } } }),
  ).toEqual({ providers: { 'model-adapter': { provider: ['chat', 'messages'] } } })
  expect(() => checkCompositionPatch({ plugins: JSON.parse('{"__proto__":{"enabled":true}}') })).toThrow()
  expect(() =>
    checkCompositionPatch({
      get loop() {
        throw new Error('getter ran')
      },
    }),
  ).toThrow('JSON data')
  expect(() => checkCompositionPatch({ plugins: { id: { config: () => undefined } } })).toThrow('JSON data')
})

it('enforces readonly, allow/deny and explicit tool sets for every invocation', () => {
  const selection = { tools: ['lookup', 'write'], toolPolicy: { readOnly: true, deny: ['write'] } }
  expect(compositionAllowsTool(selection, 'lookup', true)).toBe(true)
  expect(compositionAllowsTool(selection, 'lookup', false)).toBe(false)
  expect(compositionAllowsTool(selection, 'write', true)).toBe(false)
  expect(compositionAllowsTool(selection, 'other', true)).toBe(false)
})

it('compiles a separate preset Host and refuses changes to a running provider tree', async () => {
  const profile = await resolveProfile(
    {
      builtin: 'local-dev',
      user: { name: 'local-dev', presets: { default: 'standard', allowed: ['standard', 'research'] } },
    },
    env,
  )
  const baseline = resolveComposition(profile)
  const packageCatalog = [{ id: 'acme/published', enabled: true }]
  expect(resolveComposition(profile, { packageCatalog })).toEqual(baseline)
  const published = resolveComposition(profile, {
    packageCatalog,
    session: { packages: [{ id: 'acme/published', source: 'runtime-snapshot', enabled: true }] },
  })
  expect(published.selection.packages).toContainEqual({
    id: 'acme/published',
    source: 'runtime-snapshot',
    enabled: true,
  })
  expect(
    resolveComposition(profile, {
      packageCatalog: [{ id: 'acme/published', enabled: false }],
      session: { packages: [{ id: 'acme/published', source: 'runtime-snapshot', enabled: true }] },
    }).selection.packages,
  ).toContainEqual({ id: 'acme/published', source: 'runtime-snapshot', enabled: false })
  expect(() =>
    resolveComposition(profile, {
      session: { packages: [{ id: 'acme/unknown', source: 'runtime-snapshot', enabled: true }] },
    }),
  ).toThrow('unknown package acme/unknown')
  const privateRow = (id: string, revision: string) =>
    createPluginRow({
      id,
      plugin: 'builtin:host/private',
      snapshotDigest: 'host-private',
      exportName: id,
      entryRevision: revision,
      extrasRevision: 'none',
      mountRevision: revision,
      config: { revision },
      inject: [],
      provides: [],
    })
  const previousSeam = privateRow('seam:approval', 'previous')
  const localSeam = privateRow('seam:approval', 'local')
  const forgedSeam = privateRow('seam:approval', 'forged')
  expect(projectCompositionRows([previousSeam], baseline, undefined, [localSeam], [previousSeam])).toEqual([])
  expect(
    projectCompositionRows([forgedSeam], baseline, undefined, [localSeam], [previousSeam]),
  ).toMatchObject([forgedSeam])
  const previousExtension = privateRow('ext:host/private', 'previous')
  const localExtension = privateRow('ext:host/private', 'local')
  expect(
    projectCompositionRows(
      [{ ...previousExtension, disabled: true }],
      baseline,
      undefined,
      [localExtension],
      [previousExtension],
    ),
  ).toMatchObject([{ ...localExtension, disabled: true }])
  const next = resolveComposition(profile, {
    preset: { name: 'research', providers: { compaction: { provider: 'sliding-window' } } },
  })
  expect(() => assertCompositionCompatible(baseline, next)).toThrow('separate Host generation')
  const compiled = profileForComposition(profile, next)
  expect(compiled.compaction?.engine).toBe('sliding-window')
  expect(compiled.presets.default).toBe('research')
  expect(compiled.hash).not.toBe(profile.hash)
  expect(validateResolvedProfile(compiled).ok).toBe(true)
  expect(
    validateProfileManifest({
      name: 'local-dev',
      bundles: ['acme/research#research'],
      composition: compiled.composition,
    }).ok,
  ).toBe(true)
  expect(validatePreset({ name: 'research', composition: { toolPolicy: { readOnly: true } } }).ok).toBe(true)
  expect(() => resolveComposition(profile, { preset: { name: 'unknown' } })).toThrow('not allowed')
})

it('saves admin bundles with optimistic concurrency and reloads desired origins', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agh-composition-'))
  roots.push(root)
  const admin = createCompositionAdmin({
    profileDir: root,
    resolveProfile: (override) =>
      resolveProfile(
        {
          builtin: 'local-dev',
          bundleCatalog: catalog,
          adminBundles: override ?? readBundleSelection(root).bundles,
        },
        env,
      ),
  })
  expect((await admin.bundles()).revision).toBe(0)
  await expect(admin.saveBundles({ revision: 0, bundles: ['missing#base'] })).rejects.toThrow()
  expect((await admin.saveBundles({ revision: 0, bundles: ['acme/research#research'] })).effect).toBe(
    'restart-required',
  )
  expect((await admin.dump()).sources.loop!.layer).toBe('admin')
  await expect(admin.saveBundles({ revision: 0, bundles: [] })).rejects.toMatchObject({
    code: 'CONFIG_REVISION_CONFLICT',
  })
  expect((await admin.bundles()).bundles).toEqual(['acme/research#research'])
})

it('canonicalizes the documented default loop alias before catalog validation and hashing', async () => {
  const profile = await resolveProfile({ builtin: 'local-dev' }, env)
  const options = {
    catalog: {
      ...runtime,
      loops: [{ id: 'agnes.default', version: '1.0.0', sourcePackage: '@agnes/core', capabilities: [] }],
    },
  }
  const alias = resolveComposition(profile, {
    ...options,
    session: { providers: { loop: { provider: 'default', version: '1.0.0' } } },
  })
  const canonical = resolveComposition(profile, {
    ...options,
    session: { providers: { loop: { provider: 'agnes.default', version: '1.0.0' } } },
  })
  expect(alias.selection.loop).toEqual({ id: 'agnes.default', version: '1.0.0' })
  expect(alias.hash).toBe(canonical.hash)
  expect(() =>
    resolveComposition(profile, {
      ...options,
      session: { providers: { loop: { provider: 'default', version: '2.0.0' } } },
    }),
  ).toThrow('unknown loop')
})

it('reads a preset selection from its one providers table', () => {
  expect(
    presetCompositionPatch({ name: 'p', providers: { 'tool-policy': { provider: 'read-only' } } }),
  ).toEqual({})
  expect(
    presetCompositionPatch({
      name: 'p',
      composition: { tools: ['lookup'] },
      providers: { 'tool-runtime': { provider: 'serial' }, compaction: { provider: 'sliding-window' } },
    }),
  ).toEqual({ tools: ['lookup'], providers: { compaction: { provider: 'sliding-window' } } })
  // A preset has one table; a second provider block in its composition is not another way to write it.
  expect(() =>
    presetCompositionPatch({
      name: 'p',
      composition: { providers: { loop: { provider: 'x', version: '1.0.0' } } },
    }),
  ).toThrow('providers table')
  expect(validatePreset({ name: 'p', providers: { 'tool-policy': { provider: 'read-only' } } }).ok).toBe(true)
  expect(validatePreset({ name: 'p', 'tool-policy': { provider: 'read-only' } }).ok).toBe(false)
})

it('resolves explicit agent presets at the session layer, with source dependency validation and no inherited launch', async () => {
  const bundles = {
    ...parsePackageBundles('acme/parent', {
      parent: { profile: { toolPolicy: { readOnly: false } } },
    }),
    ...parsePackageBundles('acme/kit', {
      writer: {
        extends: ['acme/parent#parent'],
        profile: { tools: ['write'], providers: { loop: { provider: 'shared', version: '1.0.0' } } },
        presets: {
          safe: { name: 'safe', composition: { toolPolicy: { readOnly: true } } },
          other: { name: 'other' },
        },
        launch: { title: { en: 'Writer' }, description: { en: 'Writer' }, preset: 'safe' },
      },
      reader: {
        profile: { tools: ['read'], providers: { loop: { provider: 'shared', version: '1.0.0' } } },
        presets: { other: { name: 'other' } },
        launch: { title: { en: 'Reader' }, description: { en: 'Reader' }, preset: 'other' },
      },
      child: { extends: ['acme/kit#writer'] },
    }),
  }
  const sources = [
    {
      id: 'acme/kit',
      version: '1.0.0',
      integrity: 'kit',
      source: 'file',
      enabled: true,
      dependencies: { 'acme/parent': '^1.0.0' },
    },
    {
      id: 'acme/parent',
      version: '1.0.0',
      integrity: 'parent',
      source: 'file',
      enabled: true,
      dependencies: {},
    },
  ]
  const selection = agentSelection('acme/kit#writer', bundles, sources)
  expect(selection.preset).toBe('safe')
  expect(selection.bundles).toEqual(['acme/kit#writer'])
  expect(selection.sources.map((source) => source.id).sort()).toEqual(['acme/kit', 'acme/parent'])
  const profile = await resolveProfile(
    { builtin: 'local-dev', user: { name: 'local-dev' }, bundleCatalog: bundles },
    env,
  )
  const admitted = {
    ...profile,
    presets: { ...profile.presets, allowed: [...profile.presets.allowed, 'safe', 'other'] },
    bundleCatalog: bundles,
  }
  const writer = resolveComposition(admitted, {
    preset: bundles['acme/kit#writer']!.document.presets!.safe!,
    sessionBundles: selection.bundles,
  })
  expect(writer.selection.toolPolicy?.readOnly).toBe(false)
  expect(writer.sources['toolPolicy.readOnly']).toEqual({ layer: 'session', name: 'acme/parent#parent' })
  const reader = resolveComposition(admitted, {
    preset: { name: 'other' },
    sessionBundles: agentSelection('acme/kit#reader', bundles, sources).bundles,
  })
  expect(reader.selection.loop).toEqual(writer.selection.loop)
  expect(reader.selection.tools).toEqual(['read'])
  expect(writer.selection.tools).toEqual(['write'])
  expect(() => agentSelection('acme/kit#child', bundles, sources)).toThrow('unknown agent')
  expect(() => agentSelection('acme/kit#missing', bundles, sources)).toThrow()
  expect(() => agentSelection('acme/kit#writer', bundles, [sources[0]!])).toThrow()
  expect(() =>
    agentSelection('acme/kit#writer', bundles, [{ ...sources[0]!, dependencies: {} }, sources[1]!]),
  ).toThrow()
  expect(() =>
    agentSelection('acme/kit#writer', bundles, [sources[0]!, { ...sources[1]!, version: '2.0.0' }]),
  ).toThrow()
  const cyclic = structuredClone(bundles)
  cyclic['acme/parent#parent']!.document.extends = ['acme/kit#writer']
  expect(() => agentSelection('acme/kit#writer', cyclic, sources)).toThrow('cycle')
})

it.each(['mcp', 'skills'] as const)(
  'role %s resource bounds use canonical IDs and empty means refusal',
  (kind) => {
    const live = {
      mcp: [{ id: 'mcp/common', name: 'Common MCP' }, { id: 'mcp/private' }],
      skills: [{ id: 'skill/common', name: 'Common Skill' }, { id: 'skill/private' }],
    }
    const id = kind === 'mcp' ? 'mcp/common' : 'skill/common'
    const input = {
      selection: { mcp: [], skills: [] },
      live,
      installed: {
        tools: [
          { name: mcpStablePrefix('common') + 'read', readOnly: true },
          { name: mcpStablePrefix('private') + 'read', readOnly: true },
        ],
      },
      resourceRequest: { kind, id: kind === 'mcp' ? 'common' : 'Common Skill' },
    }
    const bound = resolveSessionCapabilities({
      ...input,
      resourceScope: { mcp: ['mcp/common'], skills: ['skill/common'] },
    })
    expect(bound[kind].filter((resource) => resource.enabled).map((resource) => resource.id)).toEqual([id])
    expect(bound.resourceRequest?.enabled).toBe(true)
    expect(bound.tools.filter((tool) => tool.enabled).map((tool) => tool.id)).toEqual([
      mcpStablePrefix('common') + 'read',
    ])
    const empty = resolveSessionCapabilities({ ...input, resourceScope: { mcp: [], skills: [] } })
    expect(empty[kind].every((resource) => !resource.enabled)).toBe(true)
    expect(empty.resourceRequest?.enabled).toBe(false)
    expect(empty.tools.every((tool) => !tool.enabled)).toBe(true)
  },
)

it('reports a session tool filter as the last word on a tool, and only a filtered session shows its rules', () => {
  const input = {
    selection: { toolPolicy: { deny: ['write'] } },
    installed: {
      tools: ['read', 'write', 'search'].map((name) => ({ name, readOnly: false })),
    },
  }
  const plain = resolveSessionCapabilities(input)
  expect(plain.tools.flatMap((tool) => tool.reasons).some((r) => r.rule.startsWith('session-'))).toBe(false)
  const filtered = resolveSessionCapabilities({
    ...input,
    toolFilter: { allow: ['read', 'write'], deny: ['read'] },
  })
  const by = (id: string) => filtered.tools.find((tool) => tool.id === id)
  const source = { layer: 'session', name: 'tool-filter' }
  expect(by('read')).toMatchObject({ enabled: false, reasons: [{ rule: 'session-deny', source }] })
  expect(by('search')).toMatchObject({ enabled: false, reasons: [{ rule: 'session-allow', source }] })
  // The profile already turned `write` off; the session allow list cannot bring it back.
  expect(by('write')).toMatchObject({ enabled: false, reasons: [{ rule: 'policy-deny' }] })
  expect(filtered.tools.filter((tool) => tool.enabled)).toEqual([])
})

it('applies disabled-plugin, config and resource changes after skipping an equivalent composition', async () => {
  const source = pluginSource("ctx.tools.register(tool('review_composition'))")
  const f = await pluginHost(source, { profileInputs: { user: { name: 'local-dev', composition: {} } } })
  try {
    const row = pluginRow()
    expect(await f.host.applyRuntimeTarget(targetOf([row]))).toMatchObject({ ok: true })
    const before = f.host.pluginGenerationStatus!().currentGenerationId
    expect(before).toEqual(expect.any(String))
    expect(await f.host.applyRuntimeTarget(targetOf([row]))).toMatchObject({ ok: true })
    expect(f.host.pluginGenerationStatus!().currentGenerationId).toEqual(before)
    const resourceTarget = buildCompleteRuntimeTarget({
      rows: [row],
      resources: { mcp: [], skills: { review: 'new resource' } },
    }).target
    expect(await f.host.applyRuntimeTarget(resourceTarget)).toMatchObject({ ok: true })
    expect(f.host.runtimeTargetSnapshot!().resource.resources).toEqual(resourceTarget.resource.resources)
    expect(
      await f.host.applyRuntimeTarget(targetOf([{ ...row, config: { revision: 'changed' } }])),
    ).toMatchObject({ ok: true })
    expect(f.host.runtimeTargetSnapshot!().tree.rows.find((entry) => entry.id === row.id)?.config).toEqual({
      revision: 'changed',
    })
    expect(await f.host.applyRuntimeTarget(targetOf([{ ...row, disabled: true }]))).toMatchObject({
      ok: true,
    })
    expect(f.host.kernel.tools.list().map((tool) => tool.name)).not.toContain('review_composition')
  } finally {
    await f.host.close()
  }
})

// Enabled-row equality must still check the exact running code's current grant.
it.each(['trust', 'capability binding', 'source removal'] as const)(
  'refuses revoked %s when only a disabled row outside the composition changes',
  async (revoked) => {
    const source = pluginSource("ctx.tools.register(tool('review_trust'))")
    let current = [source]
    const f = await pluginHost(source, {
      profileInputs: { user: { name: 'local-dev', composition: {} } },
      runtimePluginSources: async () => current,
    })
    try {
      const row = pluginRow()
      const excluded = pluginRow('ext:acme/excluded', 'unused', true)
      expect(await f.host.applyRuntimeTarget(targetOf([row, excluded]))).toMatchObject({ ok: true })
      current =
        revoked === 'source removal'
          ? []
          : [
              {
                ...source,
                trusted: revoked !== 'trust',
                snapshot: {
                  ...source.snapshot,
                  capabilityHash:
                    revoked === 'capability binding' ? 'revoked' : source.snapshot.capabilityHash,
                },
              },
            ]
      const before = f.host.pluginGenerationStatus!().currentGenerationId
      // Effective enabled rows are identical, but their authority has changed since publication.
      const result = await f.host.applyRuntimeTarget(targetOf([row]))
      expect(result.ok).toBe(false)
      expect(result.publication?.containers).toContainEqual(
        expect.objectContaining({
          status: 'failed',
          error: expect.stringContaining('E_GENERATION_UNTRUSTED'),
        }),
      )
      current = [source]
      expect(await f.host.applyRuntimeTarget(targetOf([row]))).toMatchObject({ ok: true })
      expect(f.host.pluginGenerationStatus!().currentGenerationId).toBe(before)
    } finally {
      await f.host.close()
    }
  },
)

it('retains enabled preset-only snapshot packages when opening a separate preset composition container', async () => {
  const vendor = '@acme/preset-only-composition'
  const directory = scratch()
  writeFileSync(
    join(directory, 'package.json'),
    `${JSON.stringify({ name: vendor, version: '1.0.0', type: 'module', exports: './index.js' })}\n`,
  )
  writeFileSync(
    join(directory, 'index.js'),
    "export const presets = { chtd: { name: 'chtd', extends: 'standard', composition: { toolPolicy: { readOnly: true } } } }\n",
  )
  const integrity = `sha256-${'9'.repeat(64)}`
  const presetSource: Readonly<RuntimePluginSnapshot> = Object.freeze({
    snapshot: Object.freeze({
      snapshotId: integrity,
      profile: 'local-dev',
      packageId: vendor,
      version: '1.0.0',
      integrity,
      treeIntegrity: hashDirectory(directory, { exclude: [] }),
      capabilityHash: 'capability',
      directory,
      contributions: Object.freeze([]),
    }),
    generation: 1,
    trusted: true,
  })
  const ordinary = pluginSource("ctx.tools.register(tool('ordinary_tool'))")
  const disabledRow = pluginRow('ext:acme/plugin-tools', 'plugin', true)
  expect(
    selectGenerationSources([ordinary, presetSource], targetOf([disabledRow]), [
      {
        id: ordinary.snapshot.packageId,
        version: '2.3.4',
        integrity: ordinary.snapshot.integrity,
        source: 'test',
        trust: 'trusted',
        enabled: true,
      },
      { id: vendor, version: '1.0.0', integrity, source: 'test', trust: 'trusted', enabled: true },
    ]).map((item) => item.snapshot.packageId),
  ).toEqual([vendor])
  expect(
    selectGenerationSources([{ ...presetSource, trusted: false }], targetOf([]), [
      { id: vendor, version: '1.0.0', integrity, source: 'test', trust: 'trusted', enabled: true },
    ]),
  ).toEqual([])

  const builtinEntry = {
    version: '0.1.0',
    source: { type: 'builtin', ref: 'builtin' },
    integrity: 'builtin:0.1.0',
    trust: 'builtin' as const,
    enabled: true,
  }
  const realPlatform = createPlatform()
  const dataDir = scratch()
  const f = await createTestHost({
    dataDir,
    platform: {
      ...realPlatform,
      os: realPlatform.os,
      matches: () => false,
      shell: realPlatform.shell,
      terminal: () => ({ color: false }),
      async probe() {},
      recordSandboxBackend() {},
      sandboxProbed: () => true,
      killTree() {},
      capability: () => ({ level: 'full', scope: [] }),
      snapshot: () => ({ os: realPlatform.os, arch: 'x64', capabilities: {} }),
    },
    runtimePluginSnapshots: [ordinary, presetSource],
    runtimePluginCatalogue: [ordinary, presetSource],
    extensionLoader: {
      import: async (file) => (await import(pathToFileURL(file).href)) as Record<string, unknown>,
    },
    lock: {
      packages: {
        '@agnes/ai': builtinEntry,
        '@agnes/base': builtinEntry,
        '@agnes/code': builtinEntry,
        [vendor]: { version: '1.0.0', integrity, trust: 'trusted', enabled: true },
      },
    },
    profileInputs: {
      user: {
        name: 'local-dev',
        computerUse: { enabled: false },
        composition: {},
        packages: [{ id: vendor, source: 'test' }],
        presets: { default: 'standard', allowed: ['standard', 'chtd'] },
      },
    },
  })
  try {
    expect(await f.host.applyRuntimeTarget(targetOf([pluginRow()]))).toMatchObject({ ok: true })
    const session = await f.host.createSession({ cwd: dataDir, preset: 'chtd' })
    expect(session.preset.name).toBe('chtd')
    await session.close()
  } finally {
    await f.host.close()
  }
})

it('separates switchableBundlePresets from bundlePresets, blocks collisions/hijacks, and cleans up empty catalog refreshes', async () => {
  const switchableCatalog = {
    ...parsePackageBundles('@agnes/code', {
      fast: {
        profile: { toolPolicy: { eager: true } },
        presets: {
          'fast-mode': { name: 'fast-mode', extends: 'standard', bundles: ['@agnes/code#fast'] },
          standard: { name: 'standard', bundles: ['@agnes/code#fast'] },
          'permission-read-only': { name: 'permission-read-only', bundles: ['@agnes/code#fast'] },
          shared: { name: 'shared', extends: 'standard', bundles: ['@agnes/code#fast'] },
          safe: { name: 'safe', extends: 'standard', bundles: ['@agnes/code#fast'] },
        },
      },
      other: {
        profile: { toolPolicy: { eager: true } },
        presets: {
          shared: { name: 'shared', extends: 'standard', bundles: ['@agnes/code#other'] },
        },
      },
    }),
    ...catalog,
  }
  const withSlashOverlay = {
    ...switchableCatalog,
    '@agnes/code#fast': {
      ...switchableCatalog['@agnes/code#fast']!,
      document: {
        ...switchableCatalog['@agnes/code#fast']!.document,
        presets: {
          ...switchableCatalog['@agnes/code#fast']!.document.presets,
          'permission/custom': { name: 'permission/custom', bundles: ['@agnes/code#fast'] },
        },
      },
    },
  }
  const collected = collectSwitchableBundlePresets(
    withSlashOverlay,
    new Set(['@agnes/code', 'acme/research']),
    { safe: { name: 'safe' } },
    new Set(),
    new Set(['standard', 'minimal']),
  )
  expect(Object.keys(collected)).toEqual(['fast-mode'])

  const baseline = await resolveProfile({ builtin: 'local-dev' }, env)
  const branchB = await resolveProfile(
    { builtin: 'local-dev', bundleCatalog: switchableCatalog, adminBundles: [] },
    env,
  )
  expect(branchB.composition).toBeUndefined()
  expect(branchB.compositionSources).toBeUndefined()
  expect(branchB.bundlePresets).toBeUndefined()
  expect(branchB.adminBundles).toBeUndefined()
  expect(branchB.bundleCatalog).toEqual(switchableCatalog)
  expect(Object.keys(branchB.switchableBundlePresets ?? {})).toEqual(['fast-mode', 'safe'])
  expect(branchB.presets.allowed).toEqual([...baseline.presets.allowed, 'fast-mode', 'safe'])

  const specializedContainer = {
    ...branchB,
    bundlePresets: { safe: { name: 'safe', composition: { toolPolicy: { readOnly: true } } } },
    presets: { default: 'safe', allowed: ['standard', 'minimal', 'safe', 'fast-mode'] },
  }
  const refreshedContainer = applyBundleCatalogRefresh(specializedContainer, {
    packages: branchB.packages,
    presets: { default: 'standard', allowed: ['standard', 'minimal', 'fast-mode', 'safe'] },
    bundleCatalog: switchableCatalog,
    switchableBundlePresets: branchB.switchableBundlePresets,
  })
  expect(refreshedContainer.bundlePresets).toEqual(specializedContainer.bundlePresets)
  expect(Object.keys(refreshedContainer.switchableBundlePresets ?? {})).toEqual(['fast-mode'])
  expect(refreshedContainer.presets.allowed).toEqual(['standard', 'minimal', 'safe', 'fast-mode'])

  const cleared = applyBundleCatalogRefresh(refreshedContainer, {
    packages: branchB.packages,
    presets: { default: 'standard', allowed: ['standard', 'minimal'] },
  })
  expect(cleared.bundlePresets).toEqual(specializedContainer.bundlePresets)
  expect(cleared.switchableBundlePresets).toBeUndefined()
  expect(cleared.bundleCatalog).toBeUndefined()
  expect(cleared.presets.allowed).toEqual(['standard', 'minimal', 'safe'])

  const scopedBefore = profileForComposition(baseline, resolveComposition(baseline))
  expect(scopedBefore.compositionToolScope?.bundlePackages).toEqual([])
  const scopedRefreshed = applyBundleCatalogRefresh(scopedBefore, {
    packages: branchB.packages,
    presets: branchB.presets,
    bundleCatalog: switchableCatalog,
    switchableBundlePresets: branchB.switchableBundlePresets,
  })
  expect(scopedRefreshed.compositionToolScope?.bundlePackages).toEqual(['@agnes/code', 'acme/research'])
})

it('isolates newly backfilled bundle tools on historical standard sessions while enabling preset hot-switch after generation migration', async () => {
  const preVendor = '@acme/pre-upgrade'
  const preSnap = `sha256-${'1'.repeat(64)}`
  const preSource = pluginSourceWith(
    [{ exportName: 'plugin', rowId: 'ext:acme/pre-upgrade', body: "ctx.tools.register(tool('pre_tool'))" }],
    { vendor: preVendor, snapshotId: preSnap },
  )
  const preManifestPath = join(preSource.snapshot.directory, 'package.json')
  const preManifest = JSON.parse(readFileSync(preManifestPath, 'utf8'))
  preManifest.agnes.bundles = { helper: { profile: { tools: ['pre_tool'] } } }
  writeFileSync(preManifestPath, JSON.stringify(preManifest))
  const preReady: RuntimePluginSnapshot = {
    ...preSource,
    enabled: true,
    snapshot: {
      ...preSource.snapshot,
      treeIntegrity: hashDirectory(preSource.snapshot.directory, { exclude: [] }),
    },
  }
  const preRow = pluginRow('ext:acme/pre-upgrade', 'plugin', false, {
    vendor: preVendor,
    snapshotId: preSnap,
  })

  const backfilledVendor = '@acme/backfilled-switch'
  const backfilledSnap = `sha256-${'2'.repeat(64)}`
  const rawBackfilled = pluginSourceWith(
    [
      {
        exportName: 'plugin',
        rowId: 'ext:acme/backfilled-switch',
        body: "ctx.tools.register(tool('backfilled_switch_tool'))",
      },
    ],
    { vendor: backfilledVendor, snapshotId: backfilledSnap },
  )
  const backfilledBundleId = `${backfilledVendor}#switch-mode`
  const switchableBundles = {
    'switch-mode': {
      profile: { toolPolicy: { eager: true } },
      presets: {
        'switch-mode': { name: 'switch-mode', extends: 'standard', bundles: [backfilledBundleId] },
      },
    },
  }
  const backfilledManifestPath = join(rawBackfilled.snapshot.directory, 'package.json')
  const backfilledManifest = JSON.parse(readFileSync(backfilledManifestPath, 'utf8'))
  backfilledManifest.agnes.bundles = switchableBundles
  writeFileSync(backfilledManifestPath, JSON.stringify(backfilledManifest))
  const backfilledReady: RuntimePluginSnapshot = {
    ...rawBackfilled,
    enabled: true,
    snapshot: {
      ...rawBackfilled.snapshot,
      treeIntegrity: hashDirectory(rawBackfilled.snapshot.directory, { exclude: [] }),
    },
  }
  const backfilledRow = pluginRow('ext:acme/backfilled-switch', 'plugin', false, {
    vendor: backfilledVendor,
    snapshotId: backfilledSnap,
  })

  const dataDir = scratch()
  const loader = {
    import: async (file: string) => (await import(pathToFileURL(file).href)) as Record<string, unknown>,
  }
  const host1 = (
    await pluginHost([preReady], {
      dataDir,
      disableSessionTitle: true,
      extensionLoader: loader,
      profileInputs: { bundleCatalog: parsePackageBundles(preVendor, preManifest.agnes.bundles) },
      runtimePluginSources: async () => [preReady],
    })
  ).host
  const sessionKey = 'historical-pre-upgrade-standard'
  try {
    expect((await host1.applyRuntimeTarget(targetOf([preRow]))).ok).toBe(true)
    const historical1 = await host1.createSession({ key: sessionKey, cwd: dataDir })
    expect(historical1.preset.name).toBe('standard')
    const saved = new CompositionSessionStore(join(dataDir, 'profiles', 'local-dev')).read(sessionKey)
    expect(saved?.tree.toolScope?.bundlePackages).toEqual([preVendor])
    expect(saved?.profile.switchableBundlePresets).toBeUndefined()
    await historical1.close()
  } finally {
    await host1.close()
  }

  const upgradedCatalog = {
    ...parsePackageBundles(preVendor, preManifest.agnes.bundles),
    ...parsePackageBundles(backfilledVendor, switchableBundles),
  }
  const host2 = (
    await pluginHost([preReady, backfilledReady], {
      dataDir,
      disableSessionTitle: true,
      extensionLoader: loader,
      profileInputs: { bundleCatalog: upgradedCatalog },
      runtimePluginSources: async () => [preReady, backfilledReady],
    })
  ).host
  try {
    expect((await host2.applyRuntimeTarget(targetOf([preRow, backfilledRow]))).ok).toBe(true)

    // Before session generation migration: historical session stays on pre-upgrade generation and fails closed on switch-mode.
    const unmigrated = await host2.createSession({ key: sessionKey, cwd: dataDir })
    expect(unmigrated.preset.name).toBe('standard')
    expect(unmigrated.currentTools().resolve('backfilled_switch_tool')).toBeUndefined()
    await expect(host2.setSessionPreset(sessionKey, 'switch-mode')).rejects.toMatchObject({
      code: 'E_PRESET_UNSUPPORTED',
      detail: { reason: 'preset-bundle-unavailable' },
    })
    await unmigrated.close()

    // Migrate historical session to the upgraded plugin generation mounting backfilledReady.
    const migrated = await host2.migrateSessionGeneration!(sessionKey)
    expect(migrated.changed).toBe(true)

    const reopened = await host2.createSession({ key: sessionKey, cwd: dataDir })
    expect(reopened.preset.name).toBe('standard')
    expect(reopened.currentTools().resolve('backfilled_switch_tool')).toBeUndefined()
    expect(
      host2.sessionCapabilities!(sessionKey).tools.find((tool) => tool.id === 'backfilled_switch_tool'),
    ).toMatchObject({
      enabled: false,
      reasons: expect.arrayContaining([expect.objectContaining({ rule: 'bundle-ownership' })]),
    })

    // Switch historical session into the newly backfilled switchable bundle preset and back out to standard.
    await host2.setSessionPreset(sessionKey, 'switch-mode')
    expect(reopened.preset.name).toBe('switch-mode')
    expect(reopened.currentTools().resolve('backfilled_switch_tool')).toBeDefined()

    await host2.setSessionPreset(sessionKey, 'standard')
    expect(reopened.preset.name).toBe('standard')
    expect(reopened.currentTools().resolve('backfilled_switch_tool')).toBeUndefined()
    await reopened.close()
  } finally {
    await host2.close()
  }
})

it('preserves live and cold-reopened retained switchable sessions on disable, scopes direct Core subagents across switches, and enforces bundle-ownership on migrated legacy bindings', async () => {
  const switchVendor = '@acme/switchable-retained'
  const switchSnap = `sha256-${'3'.repeat(64)}`
  const sharedVendor = '@acme/shared-deferred'
  const sharedSnap = `sha256-${'4'.repeat(64)}`
  const rawSwitch = pluginSourceWith(
    [
      {
        exportName: 'plugin',
        rowId: 'ext:acme/switchable-retained',
        body: "ctx.tools.register(tool('retained_switch_tool'))",
      },
    ],
    { vendor: switchVendor, snapshotId: switchSnap },
  )
  const rawShared = pluginSourceWith(
    [
      {
        exportName: 'plugin',
        rowId: 'ext:acme/shared-deferred',
        body: "const t = tool('shared_deferred_tool'); ctx.tools.register({ ...t, meta: { ...t.meta, deferLoading: true } })",
      },
    ],
    { vendor: sharedVendor, snapshotId: sharedSnap },
  )
  const sharedEnabled: RuntimePluginSnapshot = { ...rawShared, enabled: true }
  const sharedRow = pluginRow('ext:acme/shared-deferred', 'plugin', false, {
    vendor: sharedVendor,
    snapshotId: sharedSnap,
  })
  const bundleId = `${switchVendor}#retained-mode`
  const skillName = 'retained-guide'
  const skillDescription = 'Retained switchable mode instructions.'
  const skillBody = 'Use the retained switchable coordination checklist.\n'
  mkdirSync(join(rawSwitch.snapshot.directory, 'skills', skillName), { recursive: true })
  writeFileSync(
    join(rawSwitch.snapshot.directory, 'skills', skillName, 'SKILL.md'),
    `---\nname: ${skillName}\ndescription: ${skillDescription}\n---\n${skillBody}`,
  )
  const bundlesDef = {
    'retained-mode': {
      mainSkills: [skillName],
      profile: { toolPolicy: { eager: true } },
      presets: {
        'retained-mode': { name: 'retained-mode', extends: 'standard', bundles: [bundleId] },
      },
    },
  }
  const manifestPath = join(rawSwitch.snapshot.directory, 'package.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  manifest.agnes.bundles = bundlesDef
  writeFileSync(manifestPath, JSON.stringify(manifest))
  const switchEnabled: RuntimePluginSnapshot = {
    ...rawSwitch,
    enabled: true,
    snapshot: {
      ...rawSwitch.snapshot,
      treeIntegrity: hashDirectory(rawSwitch.snapshot.directory, { exclude: [] }),
    },
  }
  const switchDisabled: RuntimePluginSnapshot = { ...switchEnabled, enabled: false }
  const enabledRow = pluginRow('ext:acme/switchable-retained', 'plugin', false, {
    vendor: switchVendor,
    snapshotId: switchSnap,
  })
  const disabledRow = pluginRow('ext:acme/switchable-retained', 'plugin', true, {
    vendor: switchVendor,
    snapshotId: switchSnap,
  })
  const parsedCatalog = parsePackageBundles(switchVendor, bundlesDef)
  const initialCatalog = {
    ...parsedCatalog,
    [bundleId]: {
      ...parsedCatalog[bundleId]!,
      mainSkills: [{ name: skillName, description: skillDescription, body: skillBody }],
    },
  }

  const dataDir = scratch()
  const loader = {
    import: async (file: string) => (await import(pathToFileURL(file).href)) as Record<string, unknown>,
  }

  const withRows = (
    host: Awaited<ReturnType<typeof createTestHost>>['host'],
    extra: ReturnType<typeof pluginRow>[],
  ) =>
    buildCompleteRuntimeTarget({
      rows: [...host.extensionRows.current(), ...extra],
      resources: { mcp: [], skills: {} },
    }).target

  // Step 0: Create a pre-upgrade legacy: true historical session on a Host without composition or bundles.
  const hostLegacy = (
    await createTestHost({
      dataDir,
      treeBudgetCredits: 100,
      disableSessionTitle: true,
      extensionLoader: loader,
      packageDirs: { '@agnes/base': join(process.cwd(), 'packages/base') },
    })
  ).host
  const legacyKey = 'legacy-historical-standard'
  try {
    expect((await hostLegacy.applyRuntimeTarget(withRows(hostLegacy, []))).ok).toBe(true)
    const legacySession = await hostLegacy.createSession({ key: legacyKey, cwd: dataDir })
    expect(legacySession.preset.name).toBe('standard')
    const legacyPin = new CompositionSessionStore(join(dataDir, 'profiles', 'local-dev')).read(legacyKey)
    expect(legacyPin?.legacy).toBe(true)
    await legacySession.close()
  } finally {
    await hostLegacy.close()
  }

  // Step 1: Boot with switchVendor enabled; test subagent tool/eager scoping, legacy migration, and setEnabled(false) retained generation isolation.
  let pluginActive = true
  const provider = new ScriptedProvider({
    models: [fakeModel({ route: 'gw', id: 'm1' })],
    scripts: [
      [
        {
          type: 'toolcall_end',
          via: 'native',
          call: {
            toolUseId: '',
            name: 'tool_describe',
            args: { name: 'subagent_spawn' },
            ordinal: 0,
          },
        },
        { type: 'done', reason: 'toolUse' },
      ],
      [
        {
          type: 'toolcall_end',
          via: 'native',
          call: {
            toolUseId: '',
            name: 'subagent_spawn',
            args: { task: 'Child after exiting switchable preset.', isolation: 'shared', wait: true },
            ordinal: 0,
          },
        },
        { type: 'done', reason: 'toolUse' },
      ],
      [
        { type: 'text_delta', delta: 'Child 1 done.' },
        { type: 'done', reason: 'stop' },
      ],
      [
        { type: 'text_delta', delta: 'Parent 1 done.' },
        { type: 'done', reason: 'stop' },
      ],
      [
        {
          type: 'toolcall_end',
          via: 'native',
          call: {
            toolUseId: '',
            name: 'subagent_spawn',
            args: { task: 'Child after entering switchable preset.', isolation: 'shared', wait: true },
            ordinal: 0,
          },
        },
        { type: 'done', reason: 'toolUse' },
      ],
      [
        { type: 'text_delta', delta: 'Child 2 done.' },
        { type: 'done', reason: 'stop' },
      ],
      [
        { type: 'text_delta', delta: 'Parent 2 done.' },
        { type: 'done', reason: 'stop' },
      ],
    ],
    onExhausted: 'error',
  })
  const host1 = (
    await pluginHost([switchEnabled, sharedEnabled], {
      dataDir,
      treeBudgetCredits: 100,
      disableSessionTitle: true,
      extensionLoader: loader,
      provider,
      packageDirs: { '@agnes/base': join(process.cwd(), 'packages/base') },
      profileInputs: { bundleCatalog: initialCatalog },
      runtimePluginSources: async () => [pluginActive ? switchEnabled : switchDisabled, sharedEnabled],
    })
  ).host
  const hotKey = 'retained-hot-switched'
  const nativeKey = 'retained-native-preset'
  let g1: string | undefined
  let g1Native: string | undefined
  try {
    expect((await host1.applyRuntimeTarget(withRows(host1, [enabledRow, sharedRow]))).ok).toBe(true)

    // Migrate legacy: true session to current generation; verify bundle-ownership blocks retained_switch_tool in standard.
    expect((await host1.migrateSessionGeneration!(legacyKey)).changed).toBe(true)
    const migratedLegacy = await host1.createSession({ key: legacyKey, cwd: dataDir })
    expect(migratedLegacy.preset.name).toBe('standard')
    expect(migratedLegacy.currentTools().resolve('retained_switch_tool')).toBeUndefined()
    expect(
      host1.sessionCapabilities!(legacyKey).tools.find((t) => t.id === 'retained_switch_tool'),
    ).toMatchObject({
      enabled: false,
      reasons: expect.arrayContaining([expect.objectContaining({ rule: 'bundle-ownership' })]),
    })
    const deniedHook = await migratedLegacy.hooks.toolCall({
      toolUseId: 'legacy-deny',
      name: 'retained_switch_tool',
      args: {},
      actor: migratedLegacy.d.actor,
      taint: false,
      meta: {
        isReadOnly: true,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: false,
        replay: 'safe',
        costHint: undefined,
        deferLoading: false,
        requiresApproval: 'never',
      },
      resolvedPolicy: {
        isReadOnly: true,
        isDestructive: false,
        replay: 'safe',
        requiresApproval: 'never',
        approvalScopes: [],
        policyVersion: 'static-v1',
      },
      executionDomain: 'workspace',
      definitionFingerprint: 'a'.repeat(64),
      policyHash: 'b'.repeat(64),
    })
    expect(deniedHook.allow).toBe(false)
    await host1.setSessionPreset(legacyKey, 'retained-mode')
    expect(migratedLegacy.currentTools().resolve('retained_switch_tool')).toBeDefined()
    await host1.setSessionPreset(legacyKey, 'standard')
    expect(migratedLegacy.currentTools().resolve('retained_switch_tool')).toBeUndefined()
    await migratedLegacy.close()

    // Direct Core subagent 1: start in retained-mode -> exit to standard -> subagent_spawn must NOT leak retained_switch_tool or eager.
    const exitedParent = await host1.createSession({
      key: 'subagent-exit-parent',
      cwd: dataDir,
      preset: 'retained-mode',
    })
    await host1.setSessionPreset(exitedParent.key, 'standard')
    await exitedParent.enqueue('next-turn', {
      content: [{ type: 'text', text: 'Spawn standard child.' }],
      actor: exitedParent.d.actor,
      kind: 'prompt',
    })
    await expect(
      exitedParent.run({ until: 'turn-end', signal: new AbortController().signal }),
    ).resolves.toMatchObject({ reason: 'completed' })
    const exitChildCall = provider.calls.find(
      (call) => call.sessionKey && call.sessionKey !== exitedParent.key,
    )
    expect(exitChildCall).toBeDefined()
    const exitChildToolNames = exitChildCall!.tools.map((t) => t.name)
    expect(exitChildToolNames).not.toContain('retained_switch_tool')
    expect(exitChildToolNames).not.toContain('shared_deferred_tool')
    await exitedParent.close()

    // Direct Core subagent 2: start in standard -> enter retained-mode -> subagent_spawn MUST get eager promotion.
    const beforeCount = provider.calls.length
    const enteredParent = await host1.createSession({ key: 'subagent-enter-parent', cwd: dataDir })
    await host1.setSessionPreset(enteredParent.key, 'retained-mode')
    await enteredParent.enqueue('next-turn', {
      content: [{ type: 'text', text: 'Spawn eager child.' }],
      actor: enteredParent.d.actor,
      kind: 'prompt',
    })
    await expect(
      enteredParent.run({ until: 'turn-end', signal: new AbortController().signal }),
    ).resolves.toMatchObject({ reason: 'completed' })
    const enterChildCall = provider.calls
      .slice(beforeCount)
      .find((call) => call.sessionKey && call.sessionKey !== enteredParent.key)
    expect(enterChildCall).toBeDefined()
    const enterChildToolNames = enterChildCall!.tools.map((t) => t.name)
    expect(enterChildToolNames).toContain('retained_switch_tool')
    expect(enterChildToolNames).toContain('shared_deferred_tool')
    await enteredParent.close()

    // Open retained sessions S_hot and S_native on g1 before disabling switchVendor.
    const sHot = await host1.createSession({ key: hotKey, cwd: dataDir })
    await host1.setSessionPreset(hotKey, 'retained-mode')
    const sNative = await host1.createSession({ key: nativeKey, cwd: dataDir, preset: 'retained-mode' })
    g1 = sHot.pluginGenerationId
    g1Native = sNative.pluginGenerationId
    expect(g1).toBeDefined()
    expect(g1Native).toBeDefined()

    // Disable switchVendor (simulating setEnabled(false)): forks g2 while keeping sHot and sNative live on g1.
    pluginActive = false
    expect((await host1.applyRuntimeTarget(withRows(host1, [disabledRow, sharedRow]))).ok).toBe(true)

    for (const retained of [sHot, sNative]) {
      expect(host1.sessionCapabilities!(retained.key).preset).toBe('retained-mode')
      expect(retained.currentTools().resolve('retained_switch_tool')).toBeDefined()
      expect(retained.currentTools().resolve('skill_read')).toBeDefined()
      await expect(
        retained.currentRuntimePromptPreloader()?.({ sessionKey: retained.key, prompt: `$${skillName}` }),
      ).resolves.toMatchObject({ note: expect.stringContaining(skillBody.trim()) })
    }

    // New sessions on g2 cannot enter retained-mode.
    await expect(
      host1.createSession({ key: 'blocked-new-native', cwd: dataDir, preset: 'retained-mode' }),
    ).rejects.toMatchObject({ code: 'E_PRESET_UNSUPPORTED' })
    const newStd = await host1.createSession({ key: 'new-g2-std', cwd: dataDir })
    expect(newStd.pluginGenerationId).not.toBe(g1)
    await expect(host1.setSessionPreset(newStd.key, 'retained-mode')).rejects.toThrow(/E_PRESET_/)
    await newStd.close()
    await sHot.close()
    await sNative.close()
  } finally {
    await host1.close()
  }

  // Step 2: Cold reopen S_hot and S_native on a fresh Host booted while switchVendor remains disabled.
  const host2 = (
    await pluginHost([switchDisabled, sharedEnabled], {
      dataDir,
      treeBudgetCredits: 100,
      disableSessionTitle: true,
      extensionLoader: loader,
      packageDirs: { '@agnes/base': join(process.cwd(), 'packages/base') },
      profileInputs: { bundleCatalog: {} },
      runtimePluginSources: async () => [switchDisabled, sharedEnabled],
    })
  ).host
  try {
    expect((await host2.applyRuntimeTarget(withRows(host2, [disabledRow, sharedRow]))).ok).toBe(true)
    // Migrating S_native or an un-exited S_hot while switchVendor is disabled refuses with E_GENERATION_INCOMPATIBLE and keeps g1 intact.
    await expect(host2.migrateSessionGeneration!(nativeKey)).rejects.toThrow('E_GENERATION_INCOMPATIBLE')
    await expect(host2.migrateSessionGeneration!(hotKey)).rejects.toThrow('E_GENERATION_INCOMPATIBLE')

    const coldHot = await host2.createSession({ key: hotKey, cwd: dataDir })
    const coldNative = await host2.createSession({ key: nativeKey, cwd: dataDir })
    expect(coldHot.pluginGenerationId).toBe(g1)
    expect(coldNative.pluginGenerationId).toBe(g1Native)
    for (const reopened of [coldHot, coldNative]) {
      expect(reopened.preset.name).toBe('retained-mode')
      expect(host2.sessionCapabilities!(reopened.key).preset).toBe('retained-mode')
      expect(reopened.currentTools().resolve('retained_switch_tool')).toBeDefined()
      expect(reopened.currentTools().resolve('skill_read')).toBeDefined()
      await expect(
        reopened.currentRuntimePromptPreloader()?.({ sessionKey: reopened.key, prompt: `$${skillName}` }),
      ).resolves.toMatchObject({ note: expect.stringContaining(skillBody.trim()) })
    }
    await host2.setSessionPreset(hotKey, 'standard')
    await host2.setSessionPreset(nativeKey, 'standard')
    await coldHot.close()
    await coldNative.close()

    // Even after switching to standard, S_native's pinned composition still depends on the disabled bundle preset.
    await expect(host2.migrateSessionGeneration!(nativeKey)).rejects.toThrow('E_GENERATION_INCOMPATIBLE')
    const reopenedNative = await host2.createSession({ key: nativeKey, cwd: dataDir })
    expect(reopenedNative.pluginGenerationId).toBe(g1Native)
    expect(reopenedNative.preset.name).toBe('standard')
    await reopenedNative.close()

    // Once S_hot switched back to standard, migrating it to g2 succeeds and revokes retained-mode cleanly.
    expect((await host2.migrateSessionGeneration!(hotKey)).changed).toBe(true)
    const migratedHot = await host2.createSession({ key: hotKey, cwd: dataDir })
    expect(migratedHot.preset.name).toBe('standard')
    await expect(host2.setSessionPreset(hotKey, 'retained-mode')).rejects.toThrow(/E_PRESET_/)
    await migratedHot.close()
  } finally {
    await host2.close()
  }
}, 30_000)

it('preserves container refusal cause on HostPublicationError without adding enumerable report keys', async () => {
  const { publishToCompositions } = await import('../../src/runtime/profile/composition-publication.js')
  const { assertHostPublication, HostPublicationError } = await import(
    '../../src/runtime/lifecycle/host-facade.js'
  )
  const rootCause = new Error('Synthetic configuration refusal')
  const wrapped = new Error('EntryTreeTransactionError', { cause: rootCause })
  const container = {
    tree: { hash: 'sha256-test' },
  } as unknown as Parameters<typeof publishToCompositions>[0] extends Iterable<infer C> ? C : never
  const { report } = await publishToCompositions([container], 'runtime-target', async () => {
    throw wrapped
  })
  expect(Object.keys(report).sort()).toEqual(['containers', 'ok', 'operation', 'recovery'])
  let caught: unknown
  try {
    assertHostPublication(report)
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(HostPublicationError)
  expect(((caught as Error).cause as Error)?.cause).toBe(rootCause)
})
