import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isWorkspacePackage, refuseWorkspacePresets } from '@agnes/host-common/presets/admission'
import { type BundleCatalog, parsePackageBundles } from '@agnes/host-common/profile/composition'
import {
  type BundleMainSkill,
  defaultVerifyIntegrity,
  defaultVerifyIntegrityAsync,
  type Lockfile,
  packageDir,
  parseAgnesPluginEntries,
  parsePackageSharedTools,
  type RuntimePluginSnapshot,
  readBundleMainSkill,
  validSharedToolsDeclaration,
  verifiedDirectoryDigestAsync,
} from '@agnes/package-manager'

export type PackageSharedToolsMap = Readonly<Record<string, readonly string[]>>
export type InstalledBundleCatalog = Readonly<{
  bundles: BundleCatalog
  packageSharedTools: PackageSharedToolsMap
}>

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
const safeKey = (key: string) => !['__proto__', 'constructor', 'prototype'].includes(key)

function sameSharedTools(
  declared: readonly string[] | undefined,
  sealed: readonly string[] | undefined,
): boolean {
  if (declared === undefined && sealed === undefined) return true
  if (declared === undefined || sealed === undefined) return false
  if (!validSharedToolsDeclaration(sealed) || declared.length !== sealed.length) return false
  const sortedSealed = [...sealed].sort(compare)
  return declared.every((name, index) => name === sortedSealed[index])
}

function readPackageBundleEntry(
  packageId: string,
  file: string,
  source: { type: string; ref: string } | undefined,
  sealedSharedTools: readonly string[] | undefined,
  catalog: Record<string, BundleCatalog[string]>,
  sharedTools: Record<string, readonly string[]>,
): void {
  const pkg = JSON.parse(readFileSync(file, 'utf8')) as {
    agnes?: { bundles?: unknown; plugins?: unknown; sharedTools?: unknown }
  }
  const agnes = pkg && typeof pkg === 'object' && !Array.isArray(pkg) ? pkg.agnes : undefined
  const parsedBundles = parsePackageBundles(packageId, agnes?.bundles)
  if (isWorkspacePackage(source))
    for (const entry of Object.values(parsedBundles)) refuseWorkspacePresets(entry.document.presets)
  const cache = new Map<string, BundleMainSkill>()
  const load = (name: string) => {
    const existing = cache.get(name)
    if (existing) return existing
    const skill = readBundleMainSkill(dirname(file), name)
    cache.set(name, skill)
    return skill
  }
  for (const entry of Object.values(parsedBundles)) {
    const names = entry.document.mainSkills
    catalog[entry.id] = names?.length
      ? Object.freeze({ ...entry, mainSkills: Object.freeze(names.map(load)) })
      : entry
  }
  let declared: readonly string[] | undefined
  if (agnes?.sharedTools !== undefined) {
    try {
      declared = parsePackageSharedTools(packageId, agnes.sharedTools, {
        plugins: parseAgnesPluginEntries(packageId, agnes.plugins),
        hasBundles: agnes.bundles !== undefined,
      })
    } catch (error) {
      throw new Error(
        `E_COMPOSITION_BUNDLE_INTEGRITY: ${error instanceof Error ? error.message : 'invalid sharedTools'}`,
        { cause: error },
      )
    }
  }
  if (!sameSharedTools(declared, sealedSharedTools))
    throw new Error(
      `E_COMPOSITION_BUNDLE_INTEGRITY: sharedTools metadata differs from sealed record for ${packageId}`,
    )
  if (declared !== undefined && Object.keys(parsedBundles).length > 0) {
    if (!safeKey(packageId))
      throw new Error(`E_COMPOSITION_BUNDLE_INTEGRITY: invalid package id for sharedTools: ${packageId}`)
    sharedTools[packageId] = declared
  }
}

function freezeSharedTools(entries: Record<string, readonly string[]>): PackageSharedToolsMap {
  const sorted: Record<string, readonly string[]> = Object.create(null)
  for (const id of Object.keys(entries).sort(compare)) sorted[id] = entries[id]!
  return Object.freeze(sorted)
}

/** Read enabled, trusted package bundle metadata and verified sharedTools in one package.json pass. */
export function readInstalledBundleCatalog(
  lock: Lockfile,
  dataDir: string,
  profile: string,
): InstalledBundleCatalog {
  const catalog: Record<string, BundleCatalog[string]> = Object.create(null)
  const sharedTools: Record<string, readonly string[]> = Object.create(null)
  const verify = defaultVerifyIntegrity(dataDir, profile)
  for (const [id, entry] of Object.entries(lock.packages)) {
    if (!entry.state.enabled || entry.state.trusted === null || entry.source.type === 'workspace') continue
    const file = join(packageDir(dataDir, profile, id), 'package.json')
    if (!existsSync(file)) continue
    verify(id, entry)
    readPackageBundleEntry(id, file, entry.source, entry.sharedTools, catalog, sharedTools)
  }
  return Object.freeze({
    bundles: Object.freeze(catalog),
    packageSharedTools: freezeSharedTools(sharedTools),
  })
}

/** Read only enabled, trusted package data; never import a bundle's executable entry. */
export function readInstalledBundles(lock: Lockfile, dataDir: string, profile: string): BundleCatalog {
  return readInstalledBundleCatalog(lock, dataDir, profile).bundles
}

/** Same installed identity checks as the offline reader, without blocking the daemon on file IO. */
export async function readInstalledBundleCatalogAsync(
  lock: Lockfile,
  dataDir: string,
  profile: string,
): Promise<InstalledBundleCatalog> {
  const catalog: Record<string, BundleCatalog[string]> = Object.create(null)
  const sharedTools: Record<string, readonly string[]> = Object.create(null)
  const verify = defaultVerifyIntegrityAsync(dataDir, profile)
  for (const [id, entry] of Object.entries(lock.packages)) {
    if (!entry.state.enabled || entry.state.trusted === null || entry.source.type === 'workspace') continue
    const file = join(packageDir(dataDir, profile, id), 'package.json')
    if (!existsSync(file)) continue
    await verify(id, entry)
    readPackageBundleEntry(id, file, entry.source, entry.sharedTools, catalog, sharedTools)
  }
  return Object.freeze({
    bundles: Object.freeze(catalog),
    packageSharedTools: freezeSharedTools(sharedTools),
  })
}

/** Same installed identity checks as the offline reader, without blocking the daemon on file IO. */
export async function readInstalledBundlesAsync(
  lock: Lockfile,
  dataDir: string,
  profile: string,
): Promise<BundleCatalog> {
  return (await readInstalledBundleCatalogAsync(lock, dataDir, profile)).bundles
}

/** Inspect the selected immutable sources at new-session admission, including hot-installed bundles and sharedTools. */
export async function readRuntimeBundleCatalog(
  sources: readonly RuntimePluginSnapshot[],
): Promise<InstalledBundleCatalog> {
  const catalog: Record<string, BundleCatalog[string]> = Object.create(null)
  const sharedTools: Record<string, readonly string[]> = Object.create(null)
  for (const source of sources) {
    const { snapshot } = source
    if (
      !source.trusted ||
      (await verifiedDirectoryDigestAsync(snapshot.directory, snapshot)) !== snapshot.treeIntegrity
    )
      throw new Error('E_COMPOSITION_BUNDLE_INTEGRITY: bundle source is not verified')
    readPackageBundleEntry(
      snapshot.packageId,
      join(snapshot.directory, 'package.json'),
      snapshot.source,
      snapshot.sharedTools,
      catalog,
      sharedTools,
    )
  }
  return Object.freeze({
    bundles: Object.freeze(catalog),
    packageSharedTools: freezeSharedTools(sharedTools),
  })
}

/** Inspect the selected immutable sources at new-session admission, including hot-installed bundles. */
export async function readRuntimeBundles(sources: readonly RuntimePluginSnapshot[]): Promise<BundleCatalog> {
  return (await readRuntimeBundleCatalog(sources)).bundles
}
