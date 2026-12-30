import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ToolRegistry } from '@agnes/core'
import { mcpStablePrefix } from '@agnes/extension-api/mcp-naming'
import { agentSelection } from '@agnes/host-common/profile/agent'
import { canonicalJson, sha256hex } from '@agnes/host-common/profile/canonical'
import {
  assertCompositionCompatible,
  type CompositionCatalog,
  checkCompositionPatch,
  checkResolvedComposition,
  checkResolvedCompositionSelection,
  compositionDump,
  expandBundles,
  parsePackageBundles,
  presetCompositionPatch,
  resolveComposition,
  validateComposition,
} from '@agnes/host-common/profile/composition'
import { resolveProfile } from '@agnes/host-common/profile/resolve'
import { checkSavedProfile } from '@agnes/host-common/profile/saved-profile'
import { createPlatform } from '@agnes/host-infrastructure/adapters/platform'
import {
  readInstalledBundleCatalog,
  readInstalledBundleCatalogAsync,
  readInstalledBundles,
  readInstalledBundlesAsync,
  readRuntimeBundleCatalog,
  readRuntimeBundles,
} from '@agnes/host-providers/profile/bundles-reader'
import { buildCompleteRuntimeTarget } from '@agnes/host-providers/runtime-target-builder'
import {
  emptyLock,
  hashDirectory,
  type Lockfile,
  packageDir,
  type RuntimePluginSnapshot,
} from '@agnes/package-manager'
import { defineTool } from '@agnes/plugin-runtime'
import { createPluginRow } from '@agnes/plugin-runtime/host'
import {
  SessionCapabilitySet,
  validateAgainst,
  validatePreset,
  validateProfileManifest,
  validateResolvedProfile,
} from '@agnes/protocol'
import { Type } from '@sinclair/typebox'
import { afterEach, expect, it } from 'vitest'
import { selectGenerationSources } from '../../src/runtime/generation/packages.js'
import { createCompositionAdmin, readBundleSelection } from '../../src/runtime/profile/bundle-selection.js'
import {
  compositionAllowsTool,
  profileForComposition,
  projectCompositionRows,
} from '../../src/runtime/profile/composition-selection.js'
import { compositionToolGroups, compositionTools } from '../../src/runtime/profile/composition-visibility.js'
import {
  sessionBundleCatalog,
  sessionPackageSharedTools,
} from '../../src/runtime/profile/session-bundle-presets.js'
import {
  capabilityEnabled,
  resolveSessionCapabilities,
  type SessionCapabilityInput,
} from '../../src/runtime/profile/session-capabilities.js'
import { createTestHost } from '../../testkit/index.js'
import {
  pluginHost,
  pluginRow,
  pluginSource,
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
    ['read', 'write', 'owned'],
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

it('exposes declared package sharedTools in ordinary sessions while keeping bundle isolation and all policy guards intact', async () => {
  const bundles = {
    ...parsePackageBundles('acme/a', {
      work: {
        profile: { providers: { loop: { provider: 'example.dag', version: '1.0.0' } } },
      },
    }),
    ...parsePackageBundles('acme/b', {
      other: {},
    }),
  }
  const legacyProfile = await resolveProfile({ builtin: 'local-dev', bundleCatalog: bundles }, env)
  const emptySharedProfile = await resolveProfile(
    { builtin: 'local-dev', bundleCatalog: bundles, packageSharedTools: {} },
    env,
  )
  expect(emptySharedProfile.hash).toBe(legacyProfile.hash)
  expect(emptySharedProfile.packageSharedTools).toBeUndefined()
  const legacyTree = resolveComposition(legacyProfile)
  expect(resolveComposition(emptySharedProfile).hash).toBe(legacyTree.hash)
  expect(legacyTree.toolScope).toEqual({ bundlePackages: ['acme/a', 'acme/b'], activePackages: [] })
  expect(Object.hasOwn(legacyTree.toolScope!, 'sharedTools')).toBe(false)

  const profile = await resolveProfile(
    {
      builtin: 'local-dev',
      bundleCatalog: bundles,
      packageSharedTools: {
        'acme/a': ['read', 'b_exclusive', 'a_shared'],
        'acme/non-bundle': ['ignored_tool'],
      },
    },
    env,
  )
  expect(profile.packageSharedTools).toEqual({
    'acme/a': ['a_shared', 'b_exclusive', 'read'],
    'acme/non-bundle': ['ignored_tool'],
  })
  expect(sessionPackageSharedTools(profile, {})).toEqual(profile.packageSharedTools)
  expect(sessionPackageSharedTools(profile, {}, new Set(['acme/a', 'acme/non-bundle']))).toBeUndefined()
  expect(
    sessionPackageSharedTools(profile, { 'acme/a': ['a_shared'] }, new Set(['acme/a', 'acme/non-bundle'])),
  ).toEqual({
    'acme/a': ['a_shared'],
  })

  const ordinary = resolveComposition(profile)
  expect(ordinary.toolScope).toEqual({
    bundlePackages: ['acme/a', 'acme/b'],
    activePackages: [],
    sharedTools: { 'acme/a': ['a_shared', 'b_exclusive', 'read'] },
  })
  expect(checkResolvedComposition(ordinary)).toEqual(ordinary)

  const compiled = profileForComposition(profile, ordinary)
  expect(compiled.compositionToolScope).toEqual(ordinary.toolScope)
  expect(validateResolvedProfile(compiled).ok).toBe(true)
  expect(validateResolvedProfile(profile).ok).toBe(true)
  expect(checkSavedProfile(compiled)).toEqual(compiled)
  expect(checkSavedProfile(profile)).toEqual(profile)

  const installedTools = [
    { name: 'read', readOnly: true },
    { name: 'a_shared', readOnly: false, packageId: 'acme/a' },
    { name: 'a_exclusive', readOnly: true, packageId: 'acme/a' },
    { name: 'b_exclusive', readOnly: true, packageId: 'acme/b' },
  ] as const

  const ordinaryCaps = resolveSessionCapabilities({
    composition: ordinary,
    installed: { tools: installedTools },
  })
  expect(ordinaryCaps.tools.filter((tool) => tool.enabled).map((tool) => tool.id)).toEqual([
    'read',
    'a_shared',
  ])
  expect(ordinaryCaps.tools.find((tool) => tool.id === 'a_exclusive')).toMatchObject({
    enabled: false,
    reasons: [{ rule: 'bundle-ownership', source: { layer: 'profile', name: 'bundle-scope' } }],
  })
  expect(ordinaryCaps.tools.find((tool) => tool.id === 'b_exclusive')).toMatchObject({
    enabled: false,
    reasons: [{ rule: 'bundle-ownership', source: { layer: 'profile', name: 'bundle-scope' } }],
  })

  const dedicated = resolveComposition(profile, { sessionBundles: ['acme/a#work'] })
  const dedicatedCaps = resolveSessionCapabilities({
    composition: dedicated,
    installed: { tools: installedTools },
  })
  expect(dedicatedCaps.tools.filter((tool) => tool.enabled).map((tool) => tool.id)).toEqual([
    'read',
    'a_shared',
    'a_exclusive',
  ])

  const blockCases: readonly (readonly [string, Partial<SessionCapabilityInput>, string, string])[] = [
    ['readOnly', { selection: { toolPolicy: { readOnly: true } } }, 'a_shared', 'read-only'],
    ['policy-deny', { selection: { toolPolicy: { deny: ['a_shared'] } } }, 'a_shared', 'policy-deny'],
    ['policy-allow', { selection: { toolPolicy: { allow: ['read'] } } }, 'a_shared', 'policy-allow'],
    ['session-deny', { toolFilter: { deny: ['a_shared'] } }, 'a_shared', 'session-deny'],
    ['session-allow', { toolFilter: { allow: ['read'] } }, 'a_shared', 'session-allow'],
    [
      'package-enabled',
      { selection: { packages: [{ id: 'acme/a', source: 'installed', enabled: false }] } },
      'a_shared',
      'package-enabled',
    ],
    ['builtin-deny', { selection: { toolPolicy: { deny: ['read'] } } }, 'read', 'policy-deny'],
  ]
  for (const [label, extra, target, expectedRule] of blockCases) {
    const caps = resolveSessionCapabilities({
      scope: ordinary.toolScope,
      installed: { tools: installedTools },
      ...extra,
    })
    expect(
      caps.tools.find((tool) => tool.id === target),
      label,
    ).toMatchObject({
      enabled: false,
      reasons: expect.arrayContaining([expect.objectContaining({ rule: expectedRule })]),
    })
  }

  const registry = new ToolRegistry()
  const makeTool = (name: string) =>
    defineTool({
      name,
      description: `tool ${name}`,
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
  registry.add(makeTool('read'), { source: '@agnes/code', trust: 'builtin', packageIdentity: '@agnes/code' })
  registry.add(makeTool('a_shared'), { source: 'acme/a', trust: 'trusted', packageIdentity: 'acme/a' })
  registry.add(makeTool('a_exclusive'), { source: 'acme/a', trust: 'trusted', packageIdentity: 'acme/a' })
  registry.add(makeTool('b_exclusive'), { source: 'acme/b', trust: 'trusted', packageIdentity: 'acme/b' })

  const ordinaryGroups = compositionToolGroups(
    compositionTools(registry, {}, ordinary.toolScope),
    ordinary,
    bundles,
  )
  expect(ordinaryGroups).toEqual([
    { packageId: '@agnes/code', reason: 'official-default', bundles: [], tools: ['read'] },
    { packageId: 'acme/a', reason: 'enabled-plugin', bundles: [], tools: ['a_shared'] },
  ])

  const dedicatedGroups = compositionToolGroups(
    compositionTools(registry, {}, dedicated.toolScope),
    dedicated,
    bundles,
  )
  expect(dedicatedGroups).toEqual([
    { packageId: '@agnes/code', reason: 'official-default', bundles: [], tools: ['read'] },
    {
      packageId: 'acme/a',
      reason: 'bundle',
      bundles: ['acme/a#work'],
      tools: ['a_exclusive', 'a_shared'],
    },
  ])

  const loopSelected = resolveComposition(profile, {
    session: { providers: { loop: { provider: 'example.dag', version: '1.0.0' } } },
  })
  const loopGroups = compositionToolGroups(
    compositionTools(registry, {}, loopSelected.toolScope),
    loopSelected,
    bundles,
  )
  expect(loopGroups).toEqual([
    { packageId: '@agnes/code', reason: 'official-default', bundles: [], tools: ['read'] },
    { packageId: 'acme/a', reason: 'selected-loop', bundles: [], tools: ['a_exclusive', 'a_shared'] },
  ])
})

it('validates persisted toolScope.sharedTools and saved packageSharedTools strictly while restoring legacy pins', async () => {
  const bundles = parsePackageBundles('acme/a', { work: {} })
  const profile = await resolveProfile(
    { builtin: 'local-dev', bundleCatalog: bundles, packageSharedTools: { 'acme/a': ['a_shared'] } },
    env,
  )
  const validTree = resolveComposition(profile)
  const rehash = (content: Record<string, unknown>) => ({
    ...content,
    hash: `sha256-${sha256hex(canonicalJson(content))}`,
  })

  const { hash: _h, toolScope: _ts, ...withoutToolScope } = validTree
  expect(checkResolvedComposition(rehash(withoutToolScope))).toMatchObject({ profile: 'local-dev' })
  expect(
    checkResolvedComposition(
      rehash({ ...withoutToolScope, toolScope: { bundlePackages: ['acme/a'], activePackages: [] } }),
    ),
  ).toMatchObject({ toolScope: { bundlePackages: ['acme/a'], activePackages: [] } })

  const tampered = structuredClone(validTree) as unknown as {
    toolScope: { sharedTools: Record<string, string[]> }
  }
  tampered.toolScope.sharedTools['acme/a']!.push('a_extra')
  expect(() => checkResolvedComposition(tampered)).toThrow('hash does not match')

  const invalidScopes: unknown[] = [
    { bundlePackages: ['acme/a'], activePackages: [], extra: true },
    { bundlePackages: ['acme/a'], activePackages: [], sharedTools: {} },
    { bundlePackages: ['acme/a'], activePackages: [], sharedTools: { 'acme/other': ['a_shared'] } },
    {
      bundlePackages: ['__proto__'],
      activePackages: [],
      sharedTools: JSON.parse('{"__proto__":["a_shared"]}'),
    },
    {
      bundlePackages: ['constructor'],
      activePackages: [],
      sharedTools: { constructor: ['a_shared'] },
    },
    {
      bundlePackages: ['prototype'],
      activePackages: [],
      sharedTools: { prototype: ['a_shared'] },
    },
    { bundlePackages: ['acme/a'], activePackages: [], sharedTools: { 'acme/a': [] } },
    { bundlePackages: ['acme/a'], activePackages: [], sharedTools: { 'acme/a': ['a_shared', 'a_shared'] } },
    { bundlePackages: ['acme/a'], activePackages: [], sharedTools: { 'acme/a': ['1bad'] } },
    { bundlePackages: ['acme/a'], activePackages: [], sharedTools: { 'acme/a': ['bad-name'] } },
    { bundlePackages: ['acme/a'], activePackages: [], sharedTools: { 'acme/a': undefined } },
    {
      bundlePackages: ['acme/a'],
      activePackages: [],
      sharedTools: { 'acme/a': Array.from({ length: 129 }, (_, i) => `t_${i}`) },
    },
  ]
  for (const toolScope of invalidScopes) {
    const candidate = rehash({ ...withoutToolScope, toolScope })
    expect(() => checkResolvedComposition(candidate)).toThrow('tool scope')
    expect(() => checkSavedProfile({ ...profile, compositionToolScope: toolScope })).toThrow('tool scope')
  }

  for (const packageSharedTools of [
    {},
    JSON.parse('{"__proto__":["a_shared"]}'),
    { 'acme/a': [] },
    { 'acme/a': ['bad-name'] },
    { 'acme/a': ['dup', 'dup'] },
  ]) {
    expect(() => checkSavedProfile({ ...profile, packageSharedTools })).toThrow('packageSharedTools')
  }
})

it.each([
  ['local:workspace/mode', false],
  ['local:home/mode', true],
] as const)('a package from %s may omit the untrusted envelope in its preset: %s', async (ref, allowed) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agh-bundle-origin-'))
  roots.push(dataDir)
  const dir = packageDir(dataDir, 'local-dev', 'acme/mode')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({
      name: 'acme/mode',
      version: '1.0.0',
      agnes: {
        bundles: { mode: { presets: { mode: { name: 'mode', model: { untrusted_envelope: false } } } } },
      },
    }),
  )
  const identity = { integrity: hashDirectory(dir), treeIntegrity: hashDirectory(dir, { exclude: [] }) }
  const at = new Date(0).toISOString()
  const entry: Lockfile['packages'][string] = {
    version: '1.0.0',
    ...identity,
    source: { type: 'local', ref },
    trust: 'trusted',
    license: 'MIT',
    dependencies: {},
    previous: null,
    state: { installed: at, trusted: at, enabled: true },
  }
  const lock: Lockfile = { ...emptyLock('local-dev', '1.4.0'), packages: { 'acme/mode': entry } }
  const snapshot = {
    ...identity,
    snapshotId: identity.integrity,
    source: entry.source,
    profile: 'local-dev',
    packageId: 'acme/mode',
    version: '1.0.0',
    capabilityHash: 'cap',
    directory: dir,
    contributions: [],
  }
  // Boot and the later reads of the same package answer alike.
  for (const read of [
    async () => readInstalledBundles(lock, dataDir, 'local-dev'),
    () => readInstalledBundlesAsync(lock, dataDir, 'local-dev'),
    () => readRuntimeBundles([{ snapshot, generation: 1, trusted: true }]),
  ])
    if (allowed) expect(Object.keys(await read())).toEqual(['acme/mode#mode'])
    else
      await expect(read()).rejects.toMatchObject({
        code: 'E_PRESET_UNSUPPORTED',
        detail: { capability: 'model.untrusted_envelope', source: 'mode' },
      })
})

it('reads verified bundle catalogs and package sharedTools in one pass and fails closed on sealed metadata drift', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'agh-bundles-reader-'))
  roots.push(dataDir)
  const makeInstalled = (id: string, sharedTools?: string[]) => {
    const dir = packageDir(dataDir, 'local-dev', id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({
        name: id,
        version: '1.0.0',
        type: 'module',
        exports: './index.js',
        agnes: {
          plugins: [{ id: `ext:${id}`, export: 'plugin', apiRange: '^5.0.0', inject: ['tools'] }],
          bundles: { work: {} },
          ...(sharedTools !== undefined ? { sharedTools } : {}),
        },
      }),
    )
    const treeIntegrity = hashDirectory(dir, { exclude: [] })
    const integrity = hashDirectory(dir)
    return { dir, treeIntegrity, integrity }
  }

  const sharedPkg = makeInstalled('acme/shared', ['z_shared', 'a_shared'])
  const legacyPkg = makeInstalled('acme/legacy')

  const lock = {
    ...emptyLock('local-dev', '1.4.0'),
    packages: {
      'acme/shared': {
        version: '1.0.0',
        integrity: sharedPkg.integrity,
        treeIntegrity: sharedPkg.treeIntegrity,
        source: { type: 'file' as const, ref: 'file:shared' },
        trust: 'trusted' as const,
        license: 'MIT',
        dependencies: {},
        previous: null,
        state: { installed: new Date(0).toISOString(), trusted: new Date(0).toISOString(), enabled: true },
        sharedTools: ['a_shared', 'z_shared'],
      },
      'acme/legacy': {
        version: '1.0.0',
        integrity: legacyPkg.integrity,
        treeIntegrity: legacyPkg.treeIntegrity,
        source: { type: 'file' as const, ref: 'file:legacy' },
        trust: 'trusted' as const,
        license: 'MIT',
        dependencies: {},
        previous: null,
        state: { installed: new Date(0).toISOString(), trusted: new Date(0).toISOString(), enabled: true },
      },
    },
  }

  const syncCatalog = readInstalledBundleCatalog(lock, dataDir, 'local-dev')
  const asyncCatalog = await readInstalledBundleCatalogAsync(lock, dataDir, 'local-dev')
  expect(Object.keys(syncCatalog.bundles).sort()).toEqual(['acme/legacy#work', 'acme/shared#work'])
  expect(syncCatalog.packageSharedTools).toEqual({ 'acme/shared': ['a_shared', 'z_shared'] })
  expect(Object.keys(syncCatalog.packageSharedTools)).toEqual(['acme/shared'])
  expect(asyncCatalog).toEqual(syncCatalog)
  expect(readInstalledBundles(lock, dataDir, 'local-dev')).toEqual(syncCatalog.bundles)
  expect(await readInstalledBundlesAsync(lock, dataDir, 'local-dev')).toEqual(syncCatalog.bundles)

  const runtimeSources: RuntimePluginSnapshot[] = [
    {
      snapshot: {
        snapshotId: sharedPkg.integrity,
        profile: 'local-dev',
        packageId: 'acme/shared',
        version: '1.0.0',
        integrity: sharedPkg.integrity,
        treeIntegrity: sharedPkg.treeIntegrity,
        capabilityHash: 'cap-shared',
        directory: sharedPkg.dir,
        sharedTools: ['a_shared', 'z_shared'],
        contributions: [],
      },
      generation: 1,
      trusted: true,
    },
    {
      snapshot: {
        snapshotId: legacyPkg.integrity,
        profile: 'local-dev',
        packageId: 'acme/legacy',
        version: '1.0.0',
        integrity: legacyPkg.integrity,
        treeIntegrity: legacyPkg.treeIntegrity,
        capabilityHash: 'cap-legacy',
        directory: legacyPkg.dir,
        contributions: [],
      },
      generation: 1,
      trusted: true,
    },
  ]
  const runtimeCatalog = await readRuntimeBundleCatalog(runtimeSources)
  expect(runtimeCatalog.packageSharedTools).toEqual({ 'acme/shared': ['a_shared', 'z_shared'] })
  expect(await readRuntimeBundles(runtimeSources)).toEqual(runtimeCatalog.bundles)

  const { sharedTools: _dropLockShared, ...sharedLockWithoutDeclared } = lock.packages['acme/shared']
  const mismatchLocks: Lockfile[] = [
    {
      ...lock,
      packages: {
        ...lock.packages,
        'acme/shared': sharedLockWithoutDeclared,
      },
    },
    {
      ...lock,
      packages: {
        ...lock.packages,
        'acme/shared': { ...lock.packages['acme/shared'], sharedTools: ['other_tool'] },
      },
    },
    {
      ...lock,
      packages: {
        ...lock.packages,
        'acme/legacy': { ...lock.packages['acme/legacy'], sharedTools: ['phantom_tool'] },
      },
    },
  ]
  for (const badLock of mismatchLocks) {
    expect(() => readInstalledBundleCatalog(badLock, dataDir, 'local-dev')).toThrow(
      'E_COMPOSITION_BUNDLE_INTEGRITY',
    )
    await expect(readInstalledBundleCatalogAsync(badLock, dataDir, 'local-dev')).rejects.toThrow(
      'E_COMPOSITION_BUNDLE_INTEGRITY',
    )
  }

  const { sharedTools: _dropSnapShared, ...sharedSnapshotWithoutDeclared } = runtimeSources[0]!.snapshot
  for (const badSources of [
    [{ ...runtimeSources[0]!, snapshot: sharedSnapshotWithoutDeclared }],
    [{ ...runtimeSources[0]!, snapshot: { ...runtimeSources[0]!.snapshot, sharedTools: ['other_tool'] } }],
    [{ ...runtimeSources[1]!, snapshot: { ...runtimeSources[1]!.snapshot, sharedTools: ['phantom_tool'] } }],
  ]) {
    await expect(readRuntimeBundleCatalog(badSources)).rejects.toThrow('E_COMPOSITION_BUNDLE_INTEGRITY')
  }
})

it('excludes newly installed bundle-owned package tools from historical pinned non-bundle sessions', async () => {
  const historicalProfile = await resolveProfile({ builtin: 'local-dev', user: { name: 'local-dev' } }, env)
  const historicalTree = resolveComposition(historicalProfile, { preset: { name: 'standard' } })
  const upgradedCatalog = parsePackageBundles('acme/new-mode', {
    mode: {
      launch: { title: { en: 'Mode' }, description: { en: 'Mode' }, preset: 'new-mode' },
      presets: { 'new-mode': { name: 'new-mode', extends: 'standard' } },
    },
  })
  const upgradedDeployment = profileForComposition(
    { ...historicalProfile, bundleCatalog: upgradedCatalog },
    historicalTree,
  )
  expect(upgradedDeployment.compositionToolScope?.bundlePackages).toContain('acme/new-mode')
  const capabilities = resolveSessionCapabilities({
    profile: upgradedDeployment,
    composition: historicalTree,
    routes: { primary: { route: 'fixture', model: 'synthetic-model' } },
    preset: { name: 'standard' },
    installed: {
      tools: [
        { name: 'read', readOnly: true },
        { name: 'mode_switch', readOnly: false, packageId: 'acme/new-mode' },
      ],
    },
  })
  expect(capabilities.tools.filter((item) => item.enabled).map((item) => item.id)).toEqual(['read'])
  expect(capabilities.tools.find((item) => item.id === 'mode_switch')).toMatchObject({
    enabled: false,
    reasons: [{ rule: 'bundle-ownership', source: { layer: 'profile', name: 'bundle-scope' } }],
  })
})
