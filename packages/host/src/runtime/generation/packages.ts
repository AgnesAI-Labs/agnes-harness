import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { StorageAdapter } from '@agnes/core'
import { HostError } from '@agnes/host-common/errors'
import { allowedPermissions, presetNameAllowed } from '@agnes/host-common/presets/admission'
import { isPermission } from '@agnes/host-common/presets/permission'
import {
  applyBundleCatalogRefresh,
  type BundleCatalog,
  type BundleCatalogRefresh,
  collectSwitchableBundlePresets,
  parsePackageBundles,
} from '@agnes/host-common/profile/composition'
import type { ResolvedPackage, ResolvedProfile } from '@agnes/host-common/profile/types'
import { RuntimePluginCatalogue } from '@agnes/host-providers/runtime-plugin-catalogue'
import {
  type BundleMainSkill,
  manifestDeclaresPresetEntry,
  type PluginGenerationSnapshot,
  parseAgnesPluginEntries,
  type RuntimePluginSnapshot,
  readBundleMainSkill,
  sameGenerationSourceIdentity,
  verifiedDirectoryDigest,
} from '@agnes/package-manager'
import { publicErrorCode } from '@agnes/protocol'
import type { Host } from '../lifecycle/host.js'
import { generationError } from './failure.js'

type Served = ReadonlyMap<string, Readonly<{ snapshot: PluginGenerationSnapshot; host: Host }>>
type GrantSources = Pick<PluginGenerationSnapshot, 'sources'>
type Scope = Readonly<{
  host: () => Host | undefined
  building?: PluginGenerationSnapshot
  boot?: readonly ResolvedPackage[]
}>
type GenerationScopeOptions = Readonly<{
  runtimePluginSources?: unknown
  runtimePluginSnapshots?: unknown
  runtimePluginCatalogue?: unknown
}>

const isGenerationScoped = (options: GenerationScopeOptions) =>
  Boolean(options.runtimePluginSources || options.runtimePluginSnapshots || options.runtimePluginCatalogue)

/**
 * Optional host grants check a row against the verified package entry of the generation that
 * selected its snapshot, the entry a fresh container is built with. A container reads the
 * generations it serves (`live`) and the candidate it is mounting in place, so a package enabled or
 * updated after the container was built is checked as a fresh container would check it, and a
 * generation retired from the container no longer grants.
 */
export function generationGrants(
  profileOf: ResolvedProfile | (() => ResolvedProfile),
  live: Served,
  options: GenerationScopeOptions = {},
) {
  const currentProfile = () => (typeof profileOf === 'function' ? profileOf() : profileOf)
  const verified = new WeakMap<GrantSources, readonly ResolvedPackage[]>()
  const mounting = new Map<Host, GrantSources>()
  const packagesOf = (generation: GrantSources): readonly ResolvedPackage[] => {
    let packages = verified.get(generation)
    if (!packages) {
      packages = Object.freeze(
        generationPackages(currentProfile(), generation.sources).map((pkg) => Object.freeze(pkg)),
      )
      verified.set(generation, packages)
    }
    return packages
  }
  const lookup =
    (scope: Scope) =>
    (packageId: string, snapshotId: string): ResolvedPackage | undefined => {
      const host = scope.host()
      const candidate = host ? mounting.get(host) : scope.building
      // Newest first: the candidate being mounted, then the published generations of this container.
      const served = [
        ...(candidate ? [candidate] : []),
        ...[...live.values()]
          .filter((generation) => host !== undefined && generation.host === host)
          .map(({ snapshot }) => snapshot)
          .reverse(),
      ]
      // The boot container keeps its boot profile until it serves its first generation.
      if (!served.length) return scope.boot?.find((pkg) => pkg.id === packageId)
      const generation = served.find(({ sources }) =>
        sources.some(
          ({ snapshot }) => snapshot.packageId === packageId && snapshot.snapshotId === snapshotId,
        ),
      )
      return generation && packagesOf(generation).find((pkg) => pkg.id === packageId)
    }
  return {
    /** The lookup of the boot container, which has no generation until it publishes one. */
    boot: (packages: readonly ResolvedPackage[], host: () => Host | undefined) =>
      lookup({ host, boot: packages }),
    /** What a container assembled from `snapshot` is given; `adopt` names it once it exists. */
    container(snapshot: PluginGenerationSnapshot, dirs?: ReadonlyMap<string, string>) {
      let adopted: Host | undefined
      const base = currentProfile()
      const profile =
        isGenerationScoped(options) || snapshot.sources.length
          ? applyBundleCatalogRefresh(
              base,
              scopeBundleRefreshForSources(base, base, snapshot.sources, [base.bundleCatalog]),
            )
          : { ...base, packages: generationPackages(base, snapshot.sources) }
      const packageDirs = new Map(dirs)
      for (const { snapshot: source } of snapshot.sources) packageDirs.set(source.packageId, source.directory)
      return {
        profile,
        packages: profile.packages,
        packageDirs,
        generationPackage: lookup({ host: () => adopted, building: snapshot }),
        adopt: (host: Host) => (adopted = host),
      }
    },
    /** Runs an in-place publication whose rows are granted against `candidate` while they mount. */
    async mounting<T>(host: Host, candidate: GrantSources, apply: () => Promise<T>) {
      mounting.set(host, candidate)
      try {
        return await apply()
      } finally {
        mounting.delete(host)
      }
    },
    refreshBundles(prev: ResolvedProfile, next: BundleCatalogRefresh): ResolvedProfile {
      return refreshGenerationBundles(prev, next, live.values(), options)
    },
  }
}

/**
 * The same code snapshot is selected under a different verified authority: a relocated source,
 * a changed grant or capability binding. Only a fresh assembly carries that authority. Packages
 * added, removed or updated are code changes, which keep their own in-place or fork rules.
 */
export function sameCodeAuthorityChanged(
  previous: readonly RuntimePluginSnapshot[],
  next: readonly RuntimePluginSnapshot[],
): boolean {
  return previous.some((before) => {
    const after = next.find(
      ({ snapshot }) =>
        snapshot.packageId === before.snapshot.packageId &&
        snapshot.snapshotId === before.snapshot.snapshotId,
    )
    return after !== undefined && !sameGenerationSourceIdentity([before], [after])
  })
}

/** A generation owns its verified provenance; current profile metadata cannot backfill an archive. */
export function generationPackages(profile: ResolvedProfile, sources: readonly RuntimePluginSnapshot[]) {
  // Keep disabled package vocabulary without importing it; retained sessions keep their own code pin.
  const packages = profile.packages
    .filter(
      (pkg) => pkg.trust === 'builtin' || !sources.some((source) => source.snapshot.packageId === pkg.id),
    )
    .map((pkg) => (pkg.trust === 'builtin' ? pkg : { ...pkg, enabled: false }))
  for (const { snapshot } of sources) {
    const previous = profile.packages.find((pkg) => pkg.id === snapshot.packageId)
    packages.push({
      ...previous,
      id: snapshot.packageId,
      version: snapshot.version,
      integrity: snapshot.integrity,
      source: snapshot.source?.ref ?? 'runtime-snapshot',
      trust: 'trusted',
      enabled: true,
    })
  }
  return packages
}

function readSnapshotSourceBundles(source: Readonly<RuntimePluginSnapshot>): BundleCatalog {
  const file = join(source.snapshot.directory, 'package.json')
  if (!source.trusted || !existsSync(file)) return {}
  const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
  const agnes = (parsed as { agnes?: unknown }).agnes
  const rawBundles =
    agnes && typeof agnes === 'object' && !Array.isArray(agnes)
      ? (agnes as { bundles?: unknown }).bundles
      : undefined
  if (rawBundles === undefined) return {}
  if (verifiedDirectoryDigest(source.snapshot.directory, source.snapshot) !== source.snapshot.treeIntegrity)
    throw new Error('E_COMPOSITION_BUNDLE_INTEGRITY: bundle source is not verified')
  const bundles = parsePackageBundles(source.snapshot.packageId, rawBundles)
  const dir = dirname(file)
  const skillCache = new Map<string, BundleMainSkill>()
  const loadSkill = (name: string) => {
    let skill = skillCache.get(name)
    if (!skill) {
      skill = readBundleMainSkill(dir, name)
      skillCache.set(name, skill)
    }
    return skill
  }
  const catalog: Record<string, BundleCatalog[string]> = {}
  for (const entry of Object.values(bundles)) {
    const names = entry.document.mainSkills
    catalog[entry.id] = names?.length
      ? Object.freeze({ ...entry, mainSkills: Object.freeze(names.map(loadSkill)) })
      : entry
  }
  return catalog
}

/** Scope bundle catalog, switchable presets and allowed preset names to one generation's sources. */
export function scopeBundleRefreshForSources(
  baseProfile: ResolvedProfile,
  next: BundleCatalogRefresh,
  sources: readonly RuntimePluginSnapshot[],
  knownCatalogs: readonly (BundleCatalog | undefined)[] = [],
  options: Readonly<{ preservePackages?: boolean }> = {},
): BundleCatalogRefresh {
  const withNextPackages: ResolvedProfile = { ...baseProfile, packages: next.packages }
  const genPackages = generationPackages(withNextPackages, sources)
  const nextDisabledIds = new Set(next.packages.filter((pkg) => !pkg.enabled).map((pkg) => pkg.id))
  const sourceIds = new Set(sources.map((source) => source.snapshot.packageId))
  const [ownCatalog, ...fallbackCatalogs] = knownCatalogs
  const mergedCatalog: Record<string, BundleCatalog[string]> = {}
  for (const [id, entry] of Object.entries(next.bundleCatalog ?? {})) {
    if (!sourceIds.has(entry.sourcePackage) && !nextDisabledIds.has(entry.sourcePackage))
      mergedCatalog[id] = entry
  }
  for (const source of sources) {
    const pkgId = source.snapshot.packageId
    const ownEntries = Object.values(ownCatalog ?? {}).filter((entry) => entry.sourcePackage === pkgId)
    if (ownEntries.length) {
      for (const entry of ownEntries) mergedCatalog[entry.id] = entry
      continue
    }
    const fromDisk = readSnapshotSourceBundles(source)
    if (Object.keys(fromDisk).length) {
      Object.assign(mergedCatalog, fromDisk)
      continue
    }
    for (const fallback of fallbackCatalogs) {
      const matched = Object.values(fallback ?? {}).filter((entry) => entry.sourcePackage === pkgId)
      if (matched.length) {
        for (const entry of matched) mergedCatalog[entry.id] = entry
        break
      }
    }
  }
  const hasCatalog =
    next.bundleCatalog !== undefined ||
    baseProfile.bundleCatalog !== undefined ||
    Object.keys(mergedCatalog).length > 0
  const bundleCatalog = hasCatalog ? mergedCatalog : undefined
  const appliedBundles = new Set([...(baseProfile.bundles ?? []), ...(baseProfile.adminBundles ?? [])])
  const oldSwitchable = new Set([
    ...Object.keys(baseProfile.switchableBundlePresets ?? {}),
    ...Object.keys(next.switchableBundlePresets ?? {}),
  ])
  const baseAllowed = (baseProfile.presets?.allowed ?? next.presets.allowed).filter(
    (name) => !oldSwitchable.has(name) || Object.hasOwn(baseProfile.bundlePresets ?? {}, name),
  )
  const prevDefault = baseProfile.presets?.default
  const nextDefault = next.presets?.default
  const reservedNames = new Set(
    [...baseAllowed, prevDefault, nextDefault].filter(
      (name): name is string =>
        Boolean(name) && (!oldSwitchable.has(name!) || Object.hasOwn(baseProfile.bundlePresets ?? {}, name!)),
    ),
  )
  const retainedSwitchable = bundleCatalog
    ? collectSwitchableBundlePresets(
        bundleCatalog,
        genPackages,
        baseProfile.bundlePresets,
        appliedBundles,
        reservedNames,
      )
    : {}
  const nextSwitchable = Object.fromEntries(
    Object.entries(next.switchableBundlePresets ?? {}).filter(([name, doc]) => {
      if (reservedNames.has(name) || Object.hasOwn(baseProfile.bundlePresets ?? {}, name)) return false
      const bundles = Array.isArray(doc.bundles) ? doc.bundles : []
      return (
        bundles.length > 0 &&
        bundles.every((id) => {
          if (typeof id !== 'string') return false
          const pkg = mergedCatalog[id]?.sourcePackage
          return appliedBundles.has(id) || (!!pkg && !sourceIds.has(pkg) && !nextDisabledIds.has(pkg))
        })
      )
    }),
  )
  const switchable = { ...nextSwitchable, ...retainedSwitchable }
  const switchableKeys = Object.keys(switchable)
  const allowed = [...new Set([...baseAllowed, ...switchableKeys])]
  const rawFallback = next.presets?.default ?? 'standard'
  const fallbackDefault =
    !oldSwitchable.has(rawFallback) || allowed.includes(rawFallback)
      ? rawFallback
      : allowed.includes('standard')
        ? 'standard'
        : (allowed[0] ?? 'standard')
  const effectiveDefault =
    prevDefault && (!oldSwitchable.has(prevDefault) || allowed.includes(prevDefault))
      ? prevDefault
      : fallbackDefault
  return {
    packages: options.preservePackages ? next.packages : genPackages,
    presets: { ...(baseProfile.presets ?? next.presets), default: effectiveDefault, allowed },
    ...(bundleCatalog !== undefined ? { bundleCatalog } : {}),
    ...(switchableKeys.length ? { switchableBundlePresets: switchable } : {}),
  }
}

/** Scope a live bundle catalog refresh to each generation's own active runtime plugin snapshots. */
export function refreshGenerationBundles(
  prev: ResolvedProfile,
  next: BundleCatalogRefresh,
  generations: Iterable<Readonly<{ snapshot: PluginGenerationSnapshot; host: Host }>>,
  options: GenerationScopeOptions,
): ResolvedProfile {
  const profile = applyBundleCatalogRefresh(prev, next)
  const scoped = isGenerationScoped(options)
  const byHost = new Map<Host, Map<string, RuntimePluginSnapshot>>()
  for (const g of generations) {
    let sources = byHost.get(g.host)
    if (!sources) {
      sources = new Map()
      byHost.set(g.host, sources)
    }
    for (const source of g.snapshot.sources) sources.set(source.snapshot.packageId, source)
  }
  for (const [host, sourceMap] of byHost) {
    const sources = [...sourceMap.values()]
    host.refreshBundleCatalog?.(
      scoped || sources.length
        ? scopeBundleRefreshForSources({ ...host.profile, packages: profile.packages }, next, sources, [
            host.profile.bundleCatalog,
            prev.bundleCatalog,
            next.bundleCatalog,
          ])
        : next,
    )
  }
  return profile
}

function isPresetOnlySource(source: Readonly<RuntimePluginSnapshot>): boolean {
  const file = join(source.snapshot.directory, 'package.json')
  if (!existsSync(file)) return false
  const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
  const manifest = parsed as Record<string, unknown>
  const agnes = manifest.agnes
  const plugins =
    agnes && typeof agnes === 'object' && !Array.isArray(agnes)
      ? (agnes as Record<string, unknown>).plugins
      : undefined
  return (
    parseAgnesPluginEntries(source.snapshot.packageId, plugins).length === 0 &&
    manifestDeclaresPresetEntry(manifest)
  )
}

/**
 * Target rows name every snapshot that mounts a plugin row; enabled preset-only snapshots declare
 * no plugin rows, so retain them from the profile's enabled package set alongside row selections.
 */
export function selectGenerationSources(
  available: readonly Readonly<RuntimePluginSnapshot>[],
  target: Parameters<RuntimePluginCatalogue['select']>[0],
  packages: ResolvedProfile['packages'],
): readonly Readonly<RuntimePluginSnapshot>[] {
  const selected = new Map(
    new RuntimePluginCatalogue(available).select(target).map((source) => [source.snapshot.packageId, source]),
  )
  for (const pkg of packages) {
    if (!pkg.enabled || pkg.trust === 'builtin' || selected.has(pkg.id)) continue
    const source = available.find(
      (candidate) =>
        candidate.trusted &&
        candidate.enabled !== false &&
        candidate.snapshot.packageId === pkg.id &&
        (!pkg.integrity || candidate.snapshot.integrity === pkg.integrity),
    )
    if (source && isPresetOnlySource(source)) selected.set(pkg.id, source)
  }
  return Object.freeze(
    [...selected.values()].sort((left, right) =>
      left.snapshot.packageId.localeCompare(right.snapshot.packageId),
    ),
  )
}

/** Verify the session's effective ledger preset remains valid on the migration target generation. */
export async function assertMigrationPresetCompatible(
  storage: StorageAdapter,
  sessionKey: string,
  targetHost: Pick<Host, 'profile' | 'validatePresetSwitch'>,
): Promise<void> {
  const [startRow] = await storage.scan(sessionKey, { type: 'session/start', order: 'desc', limit: 1 })
  const afterStartSeq = startRow?.seq
  const presetRows = await storage.scan(sessionKey, {
    type: 'x/core/preset-switch',
    order: 'desc',
    limit: 1,
    ...(afterStartSeq === undefined ? {} : { fromSeq: afterStartSeq + 1 }),
  })
  const lastPresetRow =
    presetRows[0] && (afterStartSeq === undefined || presetRows[0].seq > afterStartSeq)
      ? presetRows[0]
      : undefined
  const lastPreset = (lastPresetRow?.data as { to?: unknown } | undefined)?.to
  const startData = startRow?.data as { preset?: unknown; permission?: unknown } | undefined
  const startPreset = startData?.preset
  const effectivePreset =
    typeof lastPreset === 'string' ? lastPreset : typeof startPreset === 'string' ? startPreset : undefined
  if (!effectivePreset) return
  try {
    targetHost.validatePresetSwitch(effectivePreset)
  } catch (cause) {
    if (cause instanceof HostError && cause.code === 'E_PRESET_UNSUPPORTED') {
      const detail = cause.detail as { capability?: unknown; reason?: unknown } | undefined
      const recorded = startData?.permission ?? targetHost.profile.permissions?.default
      if (
        detail?.capability === 'preset' &&
        detail.reason === undefined &&
        presetNameAllowed(targetHost.profile, effectivePreset) &&
        isPermission(recorded) &&
        allowedPermissions(targetHost.profile).includes(recorded)
      ) {
        return
      }
    }
    if (publicErrorCode(cause)?.startsWith('E_PRESET_')) {
      throw generationError(
        'E_GENERATION_INCOMPATIBLE',
        `target generation does not support session preset ${effectivePreset}`,
        { cause },
      )
    }
    throw cause
  }
}
