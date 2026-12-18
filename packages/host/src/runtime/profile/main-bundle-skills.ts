import { AsyncLocalStorage } from 'node:async_hooks'
import { type SessionImpl, sha256Hex, type ToolRegistry, ToolRegistryView } from '@agnes/core'
import type { PresetDoc } from '@agnes/host-common/presets/types'
import {
  type BundleCatalog,
  type BundleCatalogEntry,
  expandBundles,
  isSessionSwitchableBundle,
} from '@agnes/host-common/profile/composition'
import type { ResolvedProfile } from '@agnes/host-common/profile/types'
import { normalizeSkillName } from '@agnes/host-extensions/resources/skill-preload'
import type { SkillActual, SkillRuntimeInput } from '@agnes/host-extensions/resources/skills'
import { CompositionSessionStore } from '@agnes/host-providers/profile/composition-state'
import { RELEASE_DEFAULTS } from '@agnes/package-manager'
import type { AssemblyContext } from '../assemble/context.js'
import { capabilityEnabled, resolveSessionCapabilities } from './session-capabilities.js'

const skillRead = 'skill_read'
const nameKey = (name: string) => normalizeSkillName(name)
const notFound = Object.freeze({ ok: false as const, code: 'NOT_FOUND' as const })
const shadowed = Object.freeze({ ok: false as const, code: 'SHADOWED' as const })
const noSkills: readonly SkillActual[] = Object.freeze([])
const noCandidates: readonly Candidate[] = Object.freeze([])
const noIds: ReadonlySet<string> = new Set()
const noOwners: ReadonlyMap<string, string> = new Map()

type Candidate = Readonly<{ bundleId: string; skill: SkillActual; packageId: string; body: string }>

function extractCandidates(entries: readonly BundleCatalogEntry[], catalog: BundleCatalog): Candidate[] {
  return entries.flatMap((entry) => {
    if (catalog[entry.id] !== entry || !entry.id.startsWith(`${entry.sourcePackage}#`)) return []
    return (entry.mainSkills ?? []).flatMap(({ name, description, body }): Candidate[] => {
      if (!entry.document.mainSkills?.includes(name)) return []
      const sourceId = sha256Hex(`main-bundle-skill\0${entry.id}\0${name}`)
      const skill: SkillActual = Object.freeze<SkillActual>({
        kind: 'skill',
        resourceId: `skill/package/package/${sourceId}`,
        name,
        description,
        revision: sha256Hex(body),
        sourceIdentity: { scope: 'package', rootKey: 'package', sourceId },
        priority: 50,
        resolution: { winner: true, shadowed: [] },
        trust: 'trusted',
        desired: 'enabled',
        actual: 'ready',
        stale: false,
      })
      return [{ bundleId: entry.id, skill, packageId: entry.sourcePackage, body }]
    })
  })
}

function enabledSwitchablePackages(ctx: AssemblyContext): ReadonlySet<string> {
  const { deps, profile } = ctx
  const disabled = new Set(profile.packages.filter((pkg) => !pkg.enabled).map((pkg) => pkg.id))
  const enabled = new Set(profile.packages.filter((pkg) => pkg.enabled).map((pkg) => pkg.id))
  for (const source of deps.runtimePluginSnapshots ?? deps.runtimePluginCatalogue ?? [])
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
  return enabled
}

function bundleCandidates(ctx: AssemblyContext): {
  candidates: readonly Candidate[]
  switchableIds: ReadonlySet<string>
} {
  const { deps, profile } = ctx
  const pin = deps.compositionPin
  const catalog = profile.bundleCatalog
  if (!catalog || !Object.values(catalog).some((entry) => entry.mainSkills?.length))
    return { candidates: [], switchableIds: new Set() }

  const filterByCapabilities = (
    items: readonly Candidate[],
    capabilityInput: Pick<Parameters<typeof resolveSessionCapabilities>[0], 'composition' | 'selection'>,
  ): Candidate[] => {
    if (!items.length) return []
    const capabilities = resolveSessionCapabilities({
      ...capabilityInput,
      installed: { tools: [{ name: skillRead, readOnly: true, packageId: RELEASE_DEFAULTS.extensionOwner }] },
      live: {
        skills: items.map(({ skill, packageId }) => ({
          id: skill.resourceId,
          name: skill.name,
          packageId,
        })),
      },
    })
    return capabilityEnabled(capabilities.tools, skillRead)
      ? items.filter(({ skill }) => capabilityEnabled(capabilities.skills, skill.resourceId))
      : []
  }

  const collected = new Map<string, Candidate>()
  if (pin?.bundles.length && deps.compositionProfileHash !== undefined) {
    const availablePinned = pin.bundles.filter((id) => {
      try {
        expandBundles([id], catalog)
        return true
      } catch {
        return false
      }
    })
    if (availablePinned.length) {
      const pinned = filterByCapabilities(
        extractCandidates(expandBundles(availablePinned, catalog), catalog),
        { composition: pin },
      )
      for (const item of pinned) collected.set(`${item.bundleId}\0${item.skill.resourceId}`, item)
    }
  }

  const enabledPackages = enabledSwitchablePackages(ctx)
  const switchableIds = new Set<string>()
  const switchableEntries: BundleCatalogEntry[] = []
  for (const entry of Object.values(catalog)) {
    if (!isSessionSwitchableBundle(entry, catalog, enabledPackages)) continue
    switchableIds.add(entry.id)
    for (const expanded of expandBundles([entry.id], catalog)) switchableEntries.push(expanded)
  }
  if (switchableEntries.length) {
    const switchable = filterByCapabilities(extractCandidates(switchableEntries, catalog), {
      selection: profile.composition ?? {},
    })
    for (const item of switchable) {
      const id = `${item.bundleId}\0${item.skill.resourceId}`
      if (!collected.has(id)) collected.set(id, item)
    }
  }
  return { candidates: [...collected.values()], switchableIds }
}

function presetBundleIds(profile: ResolvedProfile, presetName: string): readonly string[] {
  const presets = { ...profile.switchableBundlePresets, ...profile.bundlePresets }
  if (!Object.keys(presets).length) return []
  const visited = new Set<string>()
  const bundles: string[] = []
  let current: string | undefined = presetName
  while (current && !visited.has(current)) {
    visited.add(current)
    const doc: PresetDoc | undefined = presets[current]
    if (!doc) break
    if (Array.isArray(doc.bundles)) {
      for (const id of doc.bundles) if (typeof id === 'string') bundles.push(id)
    }
    current = doc.extends
  }
  return bundles
}

function eligibleRoot(ctx: AssemblyContext, key: string): SessionImpl | undefined {
  const session = ctx.live.kernel.peek()?.get(key)
  const start = session?.state.session
  if (
    !session ||
    !start ||
    start.key !== key ||
    session.closingOrClosed ||
    start.delegation !== undefined ||
    start.imported !== undefined ||
    (start as { fork?: unknown }).fork !== undefined ||
    session.d.delegation !== undefined ||
    session.d.roleDelegation !== undefined ||
    ((start.parent !== undefined || session.d.log.parent !== undefined) && session.state.humanFork !== true)
  )
    return undefined
  return session
}

/** A body-only native Skill view: no global registration, persisted Skill resource, or file fence. */
export function createMainBundleSkills(ctx: AssemblyContext) {
  let cachedCatalog: ResolvedProfile['bundleCatalog']
  let hasCatalog = false
  let cached = { candidates: noCandidates, switchableIds: noIds, owners: noOwners }
  const current = () => {
    if (!hasCatalog || cachedCatalog !== ctx.profile.bundleCatalog) {
      hasCatalog = true
      cachedCatalog = ctx.profile.bundleCatalog
      const next = bundleCandidates(ctx)
      cached = {
        ...next,
        owners: next.candidates.length
          ? new Map(next.candidates.map(({ skill, packageId }) => [skill.resourceId, packageId]))
          : noOwners,
      }
    }
    return cached
  }
  const store = new CompositionSessionStore(ctx.deps.profileDir)

  const activeBundleIds = (session: SessionImpl): ReadonlySet<string> => {
    const { switchableIds } = current()
    const catalog = ctx.profile.bundleCatalog ?? {}
    const active = new Set<string>()
    const presetBundles = presetBundleIds(ctx.profile, session.preset.name)
    if (presetBundles.length) {
      for (const entry of expandBundles(presetBundles, catalog)) active.add(entry.id)
    }
    const { compositionPin, compositionProfileHash } = ctx.deps
    if (compositionPin?.bundles.length && compositionProfileHash !== undefined) {
      const binding = store.readIfValid(session.key)
      if (
        binding &&
        !binding.legacy &&
        binding.tree.hash === compositionPin.hash &&
        binding.profile.hash === compositionProfileHash
      ) {
        const retained =
          session.preset.name === binding.tree.preset
            ? binding.tree.bundles
            : binding.tree.bundles.filter((id) => !switchableIds.has(id))
        for (const entry of expandBundles(retained, catalog)) active.add(entry.id)
      }
    }
    return active
  }

  const activeScope = (key: string) => {
    const { candidates } = current()
    if (!candidates.length) return undefined
    const session = eligibleRoot(ctx, key)
    if (!session) return undefined
    const allow = session.preset.tools.allow
    const filter = session.toolFilter
    const canRead =
      (allow === undefined || allow.includes(skillRead)) &&
      (filter.allow === undefined || filter.allow.includes(skillRead)) &&
      !filter.deny?.includes(skillRead) &&
      session.d.registry.resolve(skillRead)?.source.source === RELEASE_DEFAULTS.skillExtension
    if (!canRead) return undefined
    const activeIds = activeBundleIds(session)
    if (!activeIds.size) return undefined
    const matched = candidates.filter((candidate) => activeIds.has(candidate.bundleId))
    if (!matched.length) return undefined
    const names = new Map<string, Candidate | null>()
    for (const candidate of matched) {
      const normalized = nameKey(candidate.skill.name)
      names.set(normalized, names.has(normalized) ? null : candidate)
    }
    // Ambiguous trusted declarations are not readable. In this scope, the reserved name cannot fall
    // through to ambient workspace content even when two selected bundles claim it.
    const winners = [...names.values()].filter((candidate) => candidate !== null)
    const listed = Object.freeze(winners.map(({ skill }) => skill))
    const bodies = new Map(
      winners.map(({ skill, body }) => [
        skill.resourceId,
        Object.freeze({ ok: true as const, content: body, revision: skill.revision }),
      ]),
    )
    return { names, listed, bodies }
  }

  const readable = (key: string) => activeScope(key) !== undefined

  const augment = (base: SkillRuntimeInput | undefined): SkillRuntimeInput => {
    // Keep the exact lease identity, not just an ambient session id whose async work might escape.
    const workspace = new AsyncLocalStorage<{ key: string; active: boolean }>()
    const scoped = (key?: string) => {
      const call = workspace.getStore()
      if (!call?.active || (key !== undefined && key !== call.key)) return undefined
      return activeScope(call.key)
    }
    const shadows = (id: string, key: string) => {
      const active = scoped(key)
      return (
        !!active &&
        base?.list().some((skill) => skill.resourceId === id && active.names.has(nameKey(skill.name)))
      )
    }
    return Object.freeze<SkillRuntimeInput>({
      ...base,
      list: () => {
        const ordinary = base?.list() ?? noSkills
        const active = scoped()
        if (!active) return ordinary
        return ordinary.length
          ? [...ordinary.filter((skill) => !active.names.has(nameKey(skill.name))), ...active.listed]
          : active.listed
      },
      read: (id, session) => {
        if (current().owners.has(id)) return scoped(session.sessionKey)?.bodies.get(id) ?? notFound
        return shadows(id, session.sessionKey) ? shadowed : (base?.read(id, session) ?? notFound)
      },
      readFile: (id, revision, path, session) => {
        if (current().owners.has(id)) return notFound
        return shadows(id, session.sessionKey)
          ? shadowed
          : (base?.readFile(id, revision, path, session) ?? notFound)
      },
      scopeWorkspace: (workspaceRoot, key, invoke) => {
        const call = { key, active: true }
        const run = async () => {
          try {
            return await workspace.run(call, invoke)
          } finally {
            call.active = false
          }
        }
        return base?.scopeWorkspace ? base.scopeWorkspace(workspaceRoot, key, run) : run()
      },
    })
  }
  const scopedViews = new WeakMap<ToolRegistry, Map<string, ToolRegistry>>()
  return {
    get owners() {
      return current().owners
    },
    augment,
    readable,
    scopeTools(key: string, tools: ToolRegistry): ToolRegistry {
      let byKey = scopedViews.get(tools)
      if (!byKey) {
        byKey = new Map()
        scopedViews.set(tools, byKey)
      }
      let view = byKey.get(key)
      if (!view) {
        view = new ToolRegistryView(tools, () => {
          const all = tools.list().map(({ name }) => name)
          const { candidates } = current()
          if (candidates.length) {
            const session = eligibleRoot(ctx, key)
            if (session) {
              const activeIds = activeBundleIds(session)
              if (candidates.some((candidate) => activeIds.has(candidate.bundleId))) return all
            }
          }
          return all.filter((name) => name !== skillRead && name !== 'skill_read_file')
        })
        byKey.set(key, view)
      }
      return view
    },
  }
}
