import { AsyncLocalStorage } from 'node:async_hooks'
import { type RegisteredTool, sha256Hex, type ToolRegistry, ToolRegistryView } from '@agnes/core'
import { isMcpServerRowId } from '@agnes/extension-api/mcp-naming'
import { resolvePreset } from '@agnes/host-common/presets/resolve'
import type { PresetDoc } from '@agnes/host-common/presets/types'
import {
  type CompositionPatch,
  expandBundles,
  isSessionSwitchableBundle,
  type ResolvedComposition,
} from '@agnes/host-common/profile/composition'
import type { ResolvedProfile } from '@agnes/host-common/profile/types'
import type { SkillRuntimeInput } from '@agnes/host-extensions/resources/skills'
import type { CompositionToolGroup } from '@agnes/host-providers/profile/composition-state'
import type { RuntimePluginSnapshot } from '@agnes/package-manager'
import type { SessionCapabilityInput } from './session-capabilities.js'
import {
  capabilityEnabled,
  capabilityToolCatalog,
  resolveSessionCapabilities,
  type SessionCapabilitySet,
} from './session-capabilities.js'

type VisibilitySelection = Pick<
  CompositionPatch,
  'packages' | 'toolPolicy' | 'tools' | 'mcp' | 'skills' | 'uiModules' | 'shell' | 'surfaces'
>

function isMcpTool(tool: RegisteredTool): boolean {
  const rowId = tool.source.pluginRowId
  return (rowId !== undefined && isMcpServerRowId(rowId)) || isMcpServerRowId(`ext:${tool.source.source}`)
}

/** A read facade; registration and leases stay owned by the generation's original registry. */
export function compositionTools(
  tools: ToolRegistry,
  selection: VisibilitySelection,
  scope?: ResolvedComposition['toolScope'],
  resolve?: (tools: ToolRegistry) => SessionCapabilitySet,
  isEager: () => boolean = () => Boolean(selection.toolPolicy?.eager),
): ToolRegistry {
  const capabilities = () =>
    resolve?.(tools) ??
    resolveSessionCapabilities({
      selection,
      scope,
      installed: { tools: capabilityToolCatalog(tools) },
    })
  const explicit = new Set(selection.tools ?? [])
  return new ToolRegistryView(
    tools,
    () =>
      capabilities()
        .tools.filter((tool) => tool.enabled)
        .map((tool) => tool.id),
    {
      test: (tool) => (isEager() && !isMcpTool(tool)) || explicit.has(tool.name),
    },
  )
}

/** Describe the actual filtered catalog, without exposing plugin configuration. */
export function compositionToolGroups(
  tools: ToolRegistry,
  tree: ResolvedComposition,
  catalog: import('@agnes/host-common/profile/composition').BundleCatalog = {},
): readonly CompositionToolGroup[] {
  const groups = new Map<
    string,
    { packageId: string; reason: CompositionToolGroup['reason']; bundles: string[]; tools: string[] }
  >()
  // Capture one authorized view. Resolving each tool again both mixes live selections and
  // repeats the full session/model capability resolver for every item in periodic status.
  for (const registered of tools.snapshot(0).byName.values()) {
    const packageId = registered.packageIdentity ?? registered.source.source
    let group = groups.get(packageId)
    if (!group) {
      const bundles = tree.bundles.filter(
        (id) => catalog[id]?.sourcePackage === packageId || id.startsWith(packageId + '#'),
      )
      group = {
        packageId,
        reason: bundles.length
          ? 'bundle'
          : tree.toolScope?.bundlePackages.includes(packageId)
            ? 'selected-loop'
            : registered.source.trust === 'builtin'
              ? 'official-default'
              : 'enabled-plugin',
        bundles,
        tools: [],
      }
      groups.set(packageId, group)
    }
    group.tools.push(registered.name)
  }
  return [...groups.values()].sort((a, b) => a.packageId.localeCompare(b.packageId))
}

/** Selection accepts stable Skill resource IDs or names; an empty list retains defaults. */
export function compositionSkills(
  input: SkillRuntimeInput | undefined,
  selection: VisibilitySelection,
  owners: ReadonlyMap<string, string> = new Map(),
  resourceScope?: (sessionKey?: string) => SessionCapabilityInput['resourceScope'],
): SkillRuntimeInput | undefined {
  if (!input) return input
  const restricted = !!selection.skills?.length || selection.packages?.some((pkg) => pkg.enabled === false)
  if (!restricted && !resourceScope) return input
  const workspace = new AsyncLocalStorage<string>()
  const capabilities = (skills = input.list(), sessionKey = workspace.getStore()) =>
    resolveSessionCapabilities({
      selection,
      ...(resourceScope?.(sessionKey) ? { resourceScope: resourceScope(sessionKey)! } : {}),
      live: {
        skills: skills.map((skill) => ({
          id: skill.resourceId,
          name: skill.name,
          packageId: owners.get(skill.resourceId),
        })),
      },
    }).skills
  const visible = (id: string, sessionKey: string) =>
    capabilityEnabled(capabilities(input.list(), sessionKey), id)
  return Object.freeze({
    ...input,
    list: () => {
      const skills = input.list()
      const set = capabilities(skills)
      return skills.filter((skill) => capabilityEnabled(set, skill.resourceId))
    },
    read: (id, session) =>
      visible(id, session.sessionKey)
        ? input.read(id, session)
        : { ok: false, code: 'UNAUTHORIZED' as const },
    readFile: (id, revision, path, session) =>
      visible(id, session.sessionKey)
        ? input.readFile(id, revision, path, session)
        : { ok: false, code: 'UNAUTHORIZED' as const },
    // Restricted reads go through read/readFile. Do not grant the broad user Skill file fence.
    readRoots: () => (restricted || resourceScope?.(workspace.getStore()) ? [] : (input.readRoots?.() ?? [])),
    scopeWorkspace: (root, sessionKey, invoke) =>
      workspace.run(sessionKey, () =>
        input.scopeWorkspace ? input.scopeWorkspace(root, sessionKey, invoke) : invoke(),
      ),
  })
}

/** Package Skill IDs are derived by the public discovery helper from attested contribution paths. */
export function compositionSkillOwners(
  sources: readonly RuntimePluginSnapshot[],
): ReadonlyMap<string, string> {
  const owners = new Map<string, string>()
  for (const source of sources)
    for (const contribution of source.snapshot.contributions) {
      if (contribution.kind !== 'skill') continue
      // Package resource identity is the persisted scope/root/location digest contract.
      const location = source.snapshot.packageId + '\0' + contribution.id + '\0' + contribution.path
      const digest = sha256Hex('package\0package\0' + location)
      const id = ['skill', 'package', 'package', digest].join('/')
      owners.set(id, source.snapshot.packageId)
    }
  return owners
}

export function compositionSurfaceAllowed(
  selection: VisibilitySelection | undefined,
  surface: 'web' | 'acp' | 'http',
): boolean {
  return capabilityEnabled(resolveSessionCapabilities({ selection }).surfaces, surface)
}

export function compositionModuleAllowed(
  selection: VisibilitySelection | undefined,
  module: { id: string; aliases?: readonly string[]; slots?: readonly string[] },
): boolean {
  return capabilityEnabled(
    resolveSessionCapabilities({
      selection,
      installed: { uiModules: [module] },
    }).uiModules,
    module.id,
  )
}

type CompositionPinHint = Readonly<{
  preset: string
  bundles: readonly string[]
  selection: { toolPolicy?: { eager?: boolean } }
}>

export function createSessionCompositionTools(
  getProfile: () => ResolvedProfile,
  presets: Readonly<Record<string, PresetDoc>>,
  compositionPin: CompositionPinHint | undefined,
  presetForSession: (sessionKey: string) => string | undefined,
  sessionCapabilities: (sessionKey: string, tools: ToolRegistry) => SessionCapabilitySet,
): (sessionKey: string, tools: ToolRegistry) => ToolRegistry {
  const sessionIsEager = createSessionEagerCheck(getProfile, presets, compositionPin, presetForSession)
  return (sessionKey, tools) => {
    const profile = getProfile()
    const hasCatalog = Boolean(profile.composition) || Object.keys(profile.bundleCatalog ?? {}).length > 0
    return hasCatalog
      ? compositionTools(
          tools,
          profile.composition ?? {},
          profile.compositionToolScope,
          (t) => sessionCapabilities(sessionKey, t),
          () => sessionIsEager(sessionKey),
        )
      : tools
  }
}

export function createSessionEagerCheck(
  getProfile: () => ResolvedProfile,
  presets: Readonly<Record<string, PresetDoc>>,
  compositionPin: CompositionPinHint | undefined,
  presetForSession: (sessionKey: string) => string | undefined,
): (sessionKey: string) => boolean {
  let cachedCatalog: ResolvedProfile['bundleCatalog']
  const presetEagerCache = new Map<string, boolean | undefined>()
  const presetEager = (profile: ResolvedProfile, presetName: string): boolean | undefined => {
    if (cachedCatalog !== profile.bundleCatalog) {
      cachedCatalog = profile.bundleCatalog
      presetEagerCache.clear()
    }
    if (presetEagerCache.has(presetName)) return presetEagerCache.get(presetName)
    let eager: boolean | undefined
    if (presets[presetName]) {
      const doc = resolvePreset(presetName, presets, { limits: profile.limits }).doc
      const bundles = Array.isArray(doc.bundles)
        ? doc.bundles.filter((id): id is string => typeof id === 'string')
        : []
      if (bundles.length) {
        for (const entry of expandBundles(bundles, profile.bundleCatalog ?? {}))
          if (entry.document.profile?.toolPolicy?.eager !== undefined)
            eager = entry.document.profile.toolPolicy.eager
      }
      const composition =
        doc.composition && typeof doc.composition === 'object'
          ? (doc.composition as { toolPolicy?: { eager?: boolean } })
          : undefined
      if (typeof composition?.toolPolicy?.eager === 'boolean') eager = composition.toolPolicy.eager
    }
    presetEagerCache.set(presetName, eager)
    return eager
  }
  return (sessionKey: string): boolean => {
    const profile = getProfile()
    const presetName = presetForSession(sessionKey)
    if (presetName && compositionPin && presetName === compositionPin.preset)
      return Boolean(compositionPin.selection.toolPolicy?.eager)
    if (presetName) {
      const override = presetEager(profile, presetName)
      if (override !== undefined) return override
      if (compositionPin && presetName !== compositionPin.preset) {
        const eagerSource = profile.compositionSources?.['toolPolicy.eager']?.name
        if (
          eagerSource &&
          compositionPin.bundles.includes(eagerSource) &&
          !profile.bundles?.includes(eagerSource) &&
          !profile.adminBundles?.includes(eagerSource)
        )
          return false
      }
    }
    return Boolean(profile.composition?.toolPolicy?.eager)
  }
}

export function profileForPresetSwitch(
  profile: ResolvedProfile,
  runtimeSnapshots: readonly RuntimePluginSnapshot[],
  compositionPin: CompositionPinHint | undefined,
  presetName: string | undefined,
  presetDoc: PresetDoc | undefined,
): ResolvedProfile {
  if (
    !presetName ||
    !compositionPin ||
    presetName === compositionPin.preset ||
    !compositionPin.bundles.length
  )
    return profile
  const disabled = new Set(profile.packages.filter((pkg) => !pkg.enabled).map((pkg) => pkg.id))
  const enabled = new Set(profile.packages.filter((pkg) => pkg.enabled).map((pkg) => pkg.id))
  for (const source of runtimeSnapshots)
    if (source.trusted && source.enabled !== false && !disabled.has(source.snapshot.packageId))
      enabled.add(source.snapshot.packageId)
  const catalog = profile.bundleCatalog ?? {}
  for (const [name, doc] of Object.entries({
    ...profile.switchableBundlePresets,
    ...profile.bundlePresets,
  })) {
    if (!profile.presets.allowed.includes(name)) continue
    const bundles = Array.isArray(doc.bundles)
      ? doc.bundles.filter((id): id is string => typeof id === 'string')
      : []
    for (const id of bundles) {
      const pkg = catalog[id]?.sourcePackage
      if (pkg && !disabled.has(pkg)) enabled.add(pkg)
    }
  }
  const presetBundles = Array.isArray(presetDoc?.bundles)
    ? presetDoc.bundles.filter((id): id is string => typeof id === 'string')
    : []
  const dropped = new Set(
    compositionPin.bundles.filter((id) => {
      if (profile.bundles?.includes(id) || profile.adminBundles?.includes(id)) return false
      if (presetBundles.includes(id)) return false
      const entry = catalog[id]
      return !!entry && isSessionSwitchableBundle(entry, catalog, enabled)
    }),
  )
  if (dropped.size === 0) return profile
  const eagerSource = profile.compositionSources?.['toolPolicy.eager']?.name
  const baseComposition = profile.composition
  let nextComposition = baseComposition
  if (baseComposition?.toolPolicy && eagerSource && dropped.has(eagerSource)) {
    const { eager: _eager, ...restPolicy } = baseComposition.toolPolicy
    nextComposition = { ...baseComposition, toolPolicy: restPolicy }
  }
  const sessionBundles = profile.sessionComposition?.bundles?.filter((id) => !dropped.has(id))
  const { compositionToolScope: _scope, sessionComposition, ...restProfile } = profile
  return {
    ...restProfile,
    ...(nextComposition ? { composition: nextComposition } : {}),
    ...(sessionComposition
      ? {
          sessionComposition: {
            ...sessionComposition,
            ...(sessionBundles ? { bundles: sessionBundles } : {}),
          },
        }
      : {}),
  }
}
