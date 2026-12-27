import { existsSync, lstatSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import {
  type PackageBlocker,
  type PackageBundledOrigin,
  type PackageContributionSummary,
  type PackagePresentation,
  type PackageProvenance,
  validatePluginMetadata,
} from '@agnes/protocol'
import { collectRead, collectReadAsync, directoryDigestSteps, type ReadSteps } from './cooperative-read.js'
import { PackageError } from './errors.js'
import { exampleParentBlockers } from './example-parent.js'
import { type InspectedUiEntry, inspectVerifiedTree } from './inspect.js'
import { canonical, capabilityHash, freezeData, readStaticJson, snapshotHash } from './integrity.js'
import { reviewedContributionsMatch } from './inventory-client-compatibility.js'
import type { LockEntry, Lockfile } from './lockfile.js'
import { assertCurrentPackageFormat } from './package-format.js'
import { readPackagePresentation } from './package-presentation.js'
import {
  capabilityPolicyBlockers,
  type PluginCapabilityPolicy,
  readPluginCapabilityPolicy,
} from './plugin-capabilities.js'
import type { AgnesPluginProvide } from './plugin-manifest.js'
import {
  enforceSourceConfiguration,
  officialCatalogVerifier,
  type PackageSourceConfiguration,
  readPackageSourceConfiguration,
  recordProvenance,
} from './provenance.js'
import { hashDirectory, packageDir, parseSource } from './sources.js'
import { previousPackageDir } from './store.js'
import { invalidatePackageVerification, type VerifyObservedDirectory } from './verification-operation.js'
import { verifyWorkspace } from './workspace.js'

export type InstalledPackage = Readonly<{
  id: string
  localFailure?: string
  localReloadRequired?: boolean
  entry: LockEntry
  directory: string | null
  presentation?: PackagePresentation
  capabilityHash: string
  trusted: boolean
  enabled: boolean
  provides?: readonly AgnesPluginProvide[]
  /** Static annotations from the current verified tree, not lock or runtime snapshot fields. */
  uiEntries?: readonly InspectedUiEntry[]
  /** The installed tree is the optional plugin this AGH ships (see provenBundledOrigin). */
  bundledOrigin?: PackageBundledOrigin
  contributions: readonly PackageContributionSummary[]
  blockers: readonly PackageBlocker[]
  verifiedRollbackTarget: Readonly<{
    source: LockEntry['source']
    version: string
    integrity: string
    capabilityHash: string
    treeIntegrity: string
    directory: string
    contributions: readonly PackageContributionSummary[]
    sharedTools?: readonly string[]
  }> | null
}>
export type InstalledInventory = Readonly<{
  profile: string
  hash: string
  packages: readonly InstalledPackage[]
}>
export { capabilityHash } from './integrity.js'

/** Closed-schema blocker used for legacy packages that claimed the daemon-owned web row space. */
export const RESERVED_WEB_ROW_BLOCKER: PackageBlocker = Object.freeze({
  code: 'incompatible',
  references: ['reserved-row-id:web:'],
})
export const LEGACY_EXTENSION_BLOCKER: PackageBlocker = Object.freeze({
  code: 'incompatible',
  references: ['legacy-extension-format:agnes.plugins-required'],
})

/** Identity/integrity reasons stay fatal: they mean the installed bytes are not what the lock recorded. */
const FATAL_INSPECTION_REASONS: ReadonlySet<string> = new Set([
  'source-identity',
  'adapter-metadata',
  'adapter-integrity',
  'excluded-directory',
])
/**
 * One classification for "this package's own contents are unusable": a PackageError raised by static
 * inspection (E_EXT_LOAD/E_API_RANGE with a reason) blocks that package row instead of the daemon.
 */
function packageShapeReason(error: unknown): string | undefined {
  if (!(error instanceof PackageError)) return undefined
  if (error.legacyCode !== 'E_EXT_LOAD' && error.legacyCode !== 'E_API_RANGE') return undefined
  const reason = error.detail.reason
  if (typeof reason !== 'string' || FATAL_INSPECTION_REASONS.has(reason)) return undefined
  return reason
}

export function isReservedRowIdPackageError(error: unknown): boolean {
  return (
    error instanceof PackageError &&
    error.legacyCode === 'E_EXT_LOAD' &&
    error.detail.reason === 'reserved-row-id'
  )
}

export function isRuntimePackageEligible(
  row: Pick<InstalledPackage, 'enabled' | 'trusted' | 'blockers'>,
): boolean {
  return row.enabled && row.trusted && row.blockers.length === 0
}

/**
 * The package carries only Bundle configuration: presets and launch entries, read by sessions from
 * the verified tree. It declares no contributions and no plugin rows, so nothing of it executes.
 * A package declaring nothing at all is not one (and installation already refuses it).
 */
export function isConfigurationOnlyPackage(
  row: Pick<InstalledPackage, 'contributions' | 'presentation' | 'entry'> | undefined,
): boolean {
  if (!row || row.contributions.length > 0 || !row.presentation || row.presentation.rows.length > 0)
    return false
  return (row.presentation.includes?.counts?.bundles ?? 0) > 0 || (row.entry.agents?.length ?? 0) > 0
}

/** A candidate/rollback snapshot may be prepared before enable, but never for an untrusted/blocked row. */
export function isSnapshotPackageEligible(row: Pick<InstalledPackage, 'trusted' | 'blockers'>): boolean {
  return row.trusted && row.blockers.length === 0
}
/** Cached static inspection is keyed by bytes verified in this operation, the full lock entry and ceiling.
 * It never caches a tree's validity, trust decision, activation state or a failed inspection. */
type VerifiedPackageDirectory = {
  capabilityHash: string
  blockers: readonly PackageBlocker[]
  provides?: readonly AgnesPluginProvide[]
  uiEntries?: readonly InspectedUiEntry[]
  bundledOrigin?: PackageBundledOrigin
}
export type InventoryVerificationCache = Map<string, VerifiedPackageDirectory>

/** Shared immutable-tree verification for installed inventory and runtime snapshots. */
function* verifyPackageDirectorySteps(
  id: string,
  entry: LockEntry,
  directory: string,
  ceiling: readonly string[],
  cache?: InventoryVerificationCache,
  verifyObservedDirectory?: VerifyObservedDirectory,
): ReadSteps<VerifiedPackageDirectory> {
  const checkedCapabilityHash = capabilityHash(entry)
  if (
    entry.contributions === undefined ||
    entry.treeIntegrity === undefined ||
    !existsSync(directory) ||
    !entry.treeIntegrity
  )
    throw new PackageError('E_LOCK_MISMATCH', 'installed inventory tree differs from lock', {
      detail: { id },
    })
  const identity = {
    version: entry.version,
    integrity: entry.integrity,
    treeIntegrity: entry.treeIntegrity,
    capabilityHash: checkedCapabilityHash,
  }
  const treeIntegrity = verifyObservedDirectory
    ? yield {
        async: () => verifyObservedDirectory(directory, identity),
        sync: () => hashDirectory(directory, { exclude: [] }),
      }
    : yield* directoryDigestSteps(
        directory,
        identity,
        false,
        // Workspace and local sources are folders the user edits; only AGH-stored trees settle.
        entry.source.type !== 'workspace' && entry.source.type !== 'local',
      )
  return verifyHashedPackageDirectory(id, entry, directory, ceiling, treeIntegrity, cache)
}

export function verifyPackageDirectory(
  id: string,
  entry: LockEntry,
  directory: string,
  ceiling: readonly string[],
  cache?: InventoryVerificationCache,
): VerifiedPackageDirectory {
  return collectRead(verifyPackageDirectorySteps(id, entry, directory, ceiling, cache))
}

/** Package-private: the caller has checked this exact identity through the operation verifier
 * or just hashed it synchronously. Never pass an earlier operation's digest or an expected lock value.
 * Write/copy/import/publication gates must establish their own fresh observation. */
export function verifyHashedPackageDirectory(
  id: string,
  entry: LockEntry,
  directory: string,
  ceiling: readonly string[],
  treeIntegrity: string,
  cache?: InventoryVerificationCache,
): VerifiedPackageDirectory {
  const hash = capabilityHash(entry)
  if (entry.contributions === undefined || treeIntegrity !== entry.treeIntegrity)
    throw new PackageError('E_LOCK_MISMATCH', 'installed inventory tree differs from lock', {
      detail: { id },
    })
  if (
    entry.provenance &&
    (entry.provenance.treeIntegrity !== entry.treeIntegrity ||
      entry.provenance.version !== entry.version ||
      canonical(entry.provenance.source) !== canonical(entry.source))
  )
    throw new PackageError('E_LOCK_MISMATCH', 'Package provenance differs from installed snapshot', {
      code: 'E_PACKAGE_PROVENANCE',
    })
  const source = parseSource(entry.source.ref)
  const key =
    source.type !== 'workspace' && source.type !== 'local' && cache
      ? canonical({ id, directory, entry, ceiling, treeIntegrity })
      : undefined
  if (key) {
    const warm = cache?.get(key)
    if (warm) return warm
  }
  let checked: ReturnType<typeof inspectVerifiedTree>
  try {
    checked = inspectVerifiedTree(
      {
        dir: directory,
        source,
        fetched: {
          dir: directory,
          version: entry.version,
          integrity: entry.integrity,
          license: entry.license,
          dependencies: entry.dependencies,
          ...(entry.releasedAt ? { releasedAt: entry.releasedAt } : {}),
        },
        ceiling,
      },
      treeIntegrity,
    )
  } catch (error) {
    if (isReservedRowIdPackageError(error))
      return { capabilityHash: hash, blockers: [RESERVED_WEB_ROW_BLOCKER] }
    if (error instanceof PackageError && error.detail.reason === 'legacy-extension-format')
      return { capabilityHash: hash, blockers: [LEGACY_EXTENSION_BLOCKER] }
    const reason = packageShapeReason(error)
    if (reason !== undefined)
      return {
        capabilityHash: hash,
        blockers: [{ code: 'incompatible', references: [reason, 'docs/guide/packages.md'] }],
      }
    throw error
  }
  if (
    checked.preview.id !== id ||
    !reviewedContributionsMatch(checked.preview.contributions, entry.contributions) ||
    canonical(checked.preview.dependencies) !== canonical(entry.dependencies) ||
    canonical(checked.preview.metadata) !== canonical(entry.metadata) ||
    canonical(checked.preview.agents) !== canonical(entry.agents) ||
    canonical(checked.preview.application) !== canonical(entry.application) ||
    canonical(checked.preview.sharedTools) !== canonical(entry.sharedTools) ||
    canonical(checked.preview.declaredCapabilities) !== canonical(entry.declaredCapabilities)
  )
    throw new PackageError('E_LOCK_MISMATCH', 'installed inventory metadata differs from lock', {
      detail: { id },
    })
  const result = freezeData({
    capabilityHash: hash,
    blockers: checked.preview.blockers,
    ...(checked.preview.provides === undefined ? {} : { provides: checked.preview.provides }),
    ...(checked.uiEntries ? { uiEntries: checked.uiEntries } : {}),
    ...(checked.preview.bundledOrigin ? { bundledOrigin: checked.preview.bundledOrigin } : {}),
  })
  if (key && cache) {
    const oldest = cache.keys().next().value
    if (cache.size >= 128 && oldest !== undefined) cache.delete(oldest)
    cache.set(key, result)
  }
  return result
}
function* verifiedRollbackTarget(
  id: string,
  entry: LockEntry,
  options: {
    dataDir: string
    profile: string
    ceiling: readonly string[]
    verificationCache?: InventoryVerificationCache
  },
  verifyObservedDirectory?: VerifyObservedDirectory,
): ReadSteps<InstalledPackage['verifiedRollbackTarget']> {
  if (entry.previous === null) return null
  const previous = entry.previous
  if (
    !previous.source ||
    !previous.treeIntegrity ||
    !previous.contributions ||
    !previous.dependencies ||
    !previous.state ||
    !previous.license ||
    !previous.trust
  ) {
    // A legacy entry's version/integrity-only previous names no retained tree: no rollback target,
    // and the row already carries its migration blocker. A modern entry's previous must be complete.
    if (entry.contributions === undefined) return null
    throw new PackageError('E_LOCK_MISMATCH', 'previous package snapshot is incomplete', {
      detail: { id, reason: 'previous-incomplete' },
    })
  }
  const snapshot = { ...structuredClone(previous), previous: null } as LockEntry
  let verified: ReturnType<typeof verifyPackageDirectory>
  try {
    verified = yield* verifyPackageDirectorySteps(
      id,
      snapshot,
      previousPackageDir(options, id),
      options.ceiling,
      options.verificationCache,
      verifyObservedDirectory,
    )
  } catch (error) {
    if (isReservedRowIdPackageError(error)) return null
    throw error
  }
  if (verified.blockers.length) return null
  if (
    snapshot.state.trusted !== null &&
    (snapshot.trustDecision?.integrity !== snapshot.integrity ||
      snapshot.trustDecision.capabilityHash !== verified.capabilityHash)
  )
    throw new PackageError('E_WORKSPACE_UNTRUSTED', 'previous package trust snapshot differs from lock', {
      detail: { id },
    })
  return freezeData({
    source: structuredClone(snapshot.source),
    version: snapshot.version,
    integrity: snapshot.integrity,
    capabilityHash: verified.capabilityHash,
    treeIntegrity: snapshot.treeIntegrity as string,
    directory: previousPackageDir(options, id),
    contributions: snapshot.contributions ?? [],
    ...(snapshot.sharedTools ? { sharedTools: [...snapshot.sharedTools] } : {}),
  })
}
type InventoryOptions = Readonly<{
  dataDir: string
  profileDir: string
  ceiling?: readonly string[]
  verificationCache?: InventoryVerificationCache
  builtinDirectory?: (id: string) => string | undefined
}>

type InventoryScope = Readonly<{
  lock: Lockfile
  options: InventoryOptions
  capabilityPolicy: PluginCapabilityPolicy
  sourceConfig: PackageSourceConfiguration
  verifyCatalog: (id: string, provenance: PackageProvenance) => PackageProvenance
}>

export function inventoryScope(lock: Lockfile, options: InventoryOptions): InventoryScope {
  const capabilityPolicy = readPluginCapabilityPolicy(options.profileDir)
  const sourceConfig = readPackageSourceConfiguration(options.profileDir)
  return {
    lock,
    options,
    capabilityPolicy,
    sourceConfig,
    verifyCatalog: officialCatalogVerifier(sourceConfig),
  }
}

function orderedEntries(lock: Lockfile) {
  return Object.entries(lock.packages).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
}

function declareStorePath(dataDir: string, profile: string, id: string, paths: Set<string>): string {
  const directory = packageDir(dataDir, profile, id)
  if (paths.has(directory)) throw new PackageError('E_LOCK_MISMATCH', 'package store path collision')
  paths.add(directory)
  return directory
}

function* inventoryRowSteps(
  { lock, options, capabilityPolicy, sourceConfig, verifyCatalog }: InventoryScope,
  id: string,
  entry: LockEntry,
  storeDirectory: string,
  verifyObservedDirectory?: VerifyObservedDirectory,
): ReadSteps<InstalledPackage> {
  let directory: string | null = storeDirectory
  if (entry.trust === 'builtin') directory = options.builtinDirectory?.(id) ?? null
  if (entry.source.type === 'workspace') {
    parseSource(entry.source.ref)
    const workspace = verifyWorkspace(lock, options.profileDir)
    if (!workspace.ok) throw new PackageError('E_LOCK_MISMATCH', 'workspace inventory is not trusted')
    directory = resolve(workspace.deployDir, entry.source.ref.slice('workspace:'.length))
  }
  const blockers: PackageBlocker[] = capabilityPolicyBlockers(entry.declaredCapabilities, capabilityPolicy)
  if (
    entry.source.type === 'local' &&
    entry.source.ref.startsWith('local:workspace/') &&
    lock.policySnapshot.workspacePackages === 'deny'
  )
    blockers.push({ code: 'policy', references: ['workspace-packages-denied'] })
  let provenance = entry.provenance
  let hash = capabilityHash(entry)
  let provides: readonly AgnesPluginProvide[] | undefined
  let uiEntries: readonly InspectedUiEntry[] | undefined
  let bundledOrigin: PackageBundledOrigin | undefined
  if (entry.contributions === undefined || entry.treeIntegrity === undefined)
    blockers.push({ code: 'unknown-contribution', references: ['static-inventory-migration-required'] })
  else {
    if (directory === null)
      throw new PackageError('E_LOCK_MISMATCH', 'installed inventory tree differs from lock', {
        detail: { id },
      })
    const verified = yield* verifyPackageDirectorySteps(
      id,
      entry,
      directory,
      options.ceiling ?? lock.policySnapshot.capabilityCeiling,
      options.verificationCache,
      verifyObservedDirectory,
    )
    provenance = verifyCatalog(
      id,
      recordProvenance(
        entry.source,
        {
          dir: directory,
          version: entry.version,
          integrity: entry.integrity,
          dependencies: entry.dependencies,
          ...(entry.provenance ? { provenance: entry.provenance } : {}),
        },
        entry.treeIntegrity,
      ),
    )
    if (entry.trust !== 'builtin') enforceSourceConfiguration(sourceConfig, provenance)
    hash = verified.capabilityHash
    provides = verified.provides
    uiEntries = verified.uiEntries
    bundledOrigin = verified.bundledOrigin
    blockers.push(
      ...verified.blockers.filter(
        (b) => !(entry.source.type === 'workspace' && b.references.includes('use-trust-workspace')),
      ),
    )
  }
  let metadata = entry.metadata
  if (entry.trust === 'builtin' && directory && existsSync(join(directory, 'package.json'))) {
    const pkg = readStaticJson(join(directory, 'package.json'))
    const author = (pkg.agnes as { metadata?: unknown } | undefined)?.metadata
    if (author !== undefined) {
      assertCurrentPackageFormat({ metadata: author })
      const checked = validatePluginMetadata(author).ok
      if (!checked) throw new PackageError('E_EXT_LOAD', 'Invalid builtin plugin metadata')
      metadata = author as NonNullable<LockEntry['metadata']>
    }
  }
  const trusted =
    entry.trust === 'builtin' ||
    (entry.state.trusted !== null &&
      entry.trustDecision?.integrity === entry.integrity &&
      entry.trustDecision.capabilityHash === hash)
  if (entry.state.trusted !== null && entry.contributions !== undefined && !trusted)
    throw new PackageError('E_WORKSPACE_UNTRUSTED', 'installed trust snapshot differs from lock', {
      detail: { id },
    })
  let presentation: PackagePresentation | undefined
  if (directory && existsSync(join(directory, 'package.json'))) {
    try {
      presentation = readPackagePresentation(directory, entry.trust === 'builtin', entry.contributions)
    } catch {
      /* Supplementary author display data must not change activation/blocker semantics. */
    }
  }
  return {
    id,
    entry: { ...entry, ...(provenance ? { provenance } : {}), ...(metadata ? { metadata } : {}) },
    directory,
    ...(presentation ? { presentation } : {}),
    capabilityHash: hash,
    trusted,
    enabled: entry.state.enabled,
    ...(provides === undefined ? {} : { provides }),
    ...(uiEntries === undefined ? {} : { uiEntries }),
    ...(bundledOrigin ? { bundledOrigin } : {}),
    contributions: entry.contributions ?? [],
    blockers,
    verifiedRollbackTarget: yield* verifiedRollbackTarget(
      id,
      entry,
      {
        dataDir: options.dataDir,
        profile: lock.profile,
        ceiling: options.ceiling ?? lock.policySnapshot.capabilityCeiling,
        ...(options.verificationCache ? { verificationCache: options.verificationCache } : {}),
      },
      verifyObservedDirectory,
    ),
  }
}

function finishInventory(profile: string, packages: InstalledPackage[]): InstalledInventory {
  for (const [index, row] of packages.entries())
    packages[index] = {
      ...row,
      blockers: [...row.blockers, ...exampleParentBlockers(row.entry, packages)],
    }
  // Store paths and derived manifest data stay out of the hash so it only changes with the lock.
  const stable = stableInventoryRows(packages)
  // Clone before freezing so callers cannot mutate the original lock through the snapshot.
  const snapshot = JSON.stringify({ profile, hash: `sha256-${snapshotHash(stable)}`, packages })
  return freezeData(JSON.parse(snapshot) as InstalledInventory)
}

function* inventoryReadSteps(lock: Lockfile, options: InventoryOptions): ReadSteps<InstalledInventory> {
  return yield* scopedInventoryReadSteps(inventoryScope(lock, options))
}

function* scopedInventoryReadSteps(
  scope: InventoryScope,
  verifyObservedDirectory?: VerifyObservedDirectory,
): ReadSteps<InstalledInventory> {
  const { lock, options } = scope
  const packages: InstalledPackage[] = []
  const paths = new Set<string>()
  for (const [id, entry] of orderedEntries(lock)) {
    yield
    const directory = declareStorePath(options.dataDir, lock.profile, id, paths)
    packages.push(yield* inventoryRowSteps(scope, id, entry, directory, verifyObservedDirectory))
  }
  return finishInventory(lock.profile, packages)
}

function directoryStat(directory: string) {
  try {
    const stat = lstatSync(directory, { throwIfNoEntry: false, bigint: true })
    if (stat?.isDirectory()) return stat
  } catch {
    // This only decides scheduling. The row verifier still reports the original error.
  }
  return undefined
}

type AssetRow = {
  id: string
  entry: LockEntry
  directory: string
  independent: boolean
}

function declareAssetRows(lock: Lockfile, options: InventoryOptions): AssetRow[] {
  const paths = new Set<string>()
  const rows = orderedEntries(lock).map(([id, entry]) => ({
    id,
    entry,
    directory: declareStorePath(options.dataDir, lock.profile, id, paths),
    independent: false,
  }))
  // These are sibling store slots. Only ordinary directories on the store's device may overlap.
  const first = rows[0]
  const store = first && directoryStat(dirname(first.directory))
  if (!store) return rows
  const roots = new Map<string, AssetRow>()
  const claim = (row: AssetRow, directory: string) => {
    const stat = directoryStat(directory)
    if (!stat?.ino || stat.dev !== store.dev) return false
    const identity = `${stat.dev}:${stat.ino}`
    const claimed = roots.get(identity)
    if (claimed) {
      claimed.independent = false
      return false
    }
    roots.set(identity, row)
    return true
  }
  for (const row of rows) {
    const { entry } = row
    if (entry.trust === 'builtin' || entry.source.type === 'local' || entry.source.type === 'workspace')
      continue
    const current = claim(row, row.directory)
    const rollback =
      entry.previous === null ||
      claim(row, previousPackageDir({ dataDir: options.dataDir, profile: lock.profile }, row.id))
    row.independent = current && rollback
  }
  return rows
}

async function readAssetInventory(lock: Lockfile, options: InventoryOptions): Promise<InstalledInventory> {
  const scope = inventoryScope(lock, {
    ...options,
    ceiling: [...(options.ceiling ?? lock.policySnapshot.capabilityCeiling)],
  })
  const rows = declareAssetRows(lock, options).entries()
  const packages: InstalledPackage[] = []
  let next = rows.next()
  let stopped = false
  const read = ({ id, entry, directory }: AssetRow) =>
    collectReadAsync(inventoryRowSteps(scope, id, entry, directory))
  const worker = async () => {
    while (!stopped && !next.done && next.value[1].independent) {
      const [index, row] = next.value
      next = rows.next()
      try {
        packages[index] = await read(row)
      } catch (error) {
        stopped = true
        return { index, error }
      }
    }
  }
  try {
    while (!next.done) {
      if (!next.value[1].independent) {
        // An editable, external, or aliased root is a barrier on both sides.
        const [index, row] = next.value
        packages[index] = await read(row)
        next = rows.next()
        continue
      }
      const first = worker()
      const second = !next.done && next.value[1].independent ? worker() : undefined
      const [a, b] = second ? await Promise.all([first, second]) : [await first]
      if (a && (!b || a.index < b.index)) throw a.error
      if (b) throw b.error
    }
    return finishInventory(lock.profile, packages)
  } catch (error) {
    // Drain first: a sibling that hashed successfully may have added a metadata digest.
    invalidatePackageVerification()
    throw error
  }
}

/** Synchronous transaction readers and async readers share every verification and refusal. */
export function readInventory(...args: Parameters<typeof inventoryReadSteps>): InstalledInventory {
  return collectRead(inventoryReadSteps(...args))
}

export function readInventoryAsync(
  lock: Lockfile,
  options: InventoryOptions,
  purpose?: 'asset-delivery',
): Promise<InstalledInventory> {
  return purpose === 'asset-delivery'
    ? readAssetInventory(lock, options)
    : collectReadAsync(inventoryReadSteps(lock, options))
}

export function readObservedInventory(
  scope: InventoryScope,
  verifyObservedDirectory: VerifyObservedDirectory,
) {
  return collectReadAsync(scopedInventoryReadSteps(scope, verifyObservedDirectory))
}

/**
 * The row shape an inventory's `hash` is computed over: store paths and derived manifest data
 * excluded so it only changes with the lock. Every independent recomputation of this hash (e.g.
 * deployment resolution re-verifying `inventory.hash`) must narrow rows through this function
 * instead of re-deriving the shape, or the two hashes silently diverge whenever a field is added
 * to `InstalledPackage`/`verifiedRollbackTarget` that isn't part of the lock-derived identity.
 */
export function stableInventoryRows(packages: readonly InstalledPackage[]): readonly (Omit<
  InstalledPackage,
  'directory' | 'verifiedRollbackTarget' | 'localFailure' | 'localReloadRequired' | 'uiEntries'
> & {
  verifiedRollbackTarget: Readonly<{
    version: string
    integrity: string
    capabilityHash: string
    treeIntegrity: string
  }> | null
})[] {
  return packages
    .filter((p) => !(p.entry.source.type === 'local' && p.directory === null))
    .map(
      ({
        directory: _directory,
        verifiedRollbackTarget: rollback,
        localFailure: _failure,
        localReloadRequired: _pending,
        uiEntries: _uiEntries,
        ...p
      }) => ({
        ...p,
        verifiedRollbackTarget: rollback && {
          version: rollback.version,
          integrity: rollback.integrity,
          capabilityHash: rollback.capabilityHash,
          treeIntegrity: rollback.treeIntegrity,
        },
      }),
    )
}
