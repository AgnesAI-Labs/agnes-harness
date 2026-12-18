import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { type BundleCatalog, parsePackageBundles } from '@agnes/host-common/profile/composition'
import {
  type BundleMainSkill,
  defaultVerifyIntegrity,
  defaultVerifyIntegrityAsync,
  type Lockfile,
  packageDir,
  type RuntimePluginSnapshot,
  readBundleMainSkill,
  verifiedDirectoryDigestAsync,
} from '@agnes/package-manager'

/** Materialize the instructions from the same verified source as the bundle, not the live workspace. */
function addVerifiedBundles(catalog: Record<string, BundleCatalog[string]>, id: string, file: string) {
  const pkg = JSON.parse(readFileSync(file, 'utf8')) as { agnes?: { bundles?: unknown } }
  const bundles = parsePackageBundles(id, pkg.agnes?.bundles)
  const cache = new Map<string, BundleMainSkill>()
  const load = (name: string) => {
    const existing = cache.get(name)
    if (existing) return existing
    const skill = readBundleMainSkill(dirname(file), name)
    cache.set(name, skill)
    return skill
  }
  for (const entry of Object.values(bundles)) {
    const names = entry.document.mainSkills
    catalog[entry.id] = names?.length
      ? Object.freeze({ ...entry, mainSkills: Object.freeze(names.map(load)) })
      : entry
  }
}

/** Read only enabled, trusted package data; never import a bundle's executable entry. */
export function readInstalledBundles(lock: Lockfile, dataDir: string, profile: string): BundleCatalog {
  const catalog: Record<string, BundleCatalog[string]> = Object.create(null)
  const verify = defaultVerifyIntegrity(dataDir, profile)
  for (const [id, entry] of Object.entries(lock.packages)) {
    if (!entry.state.enabled || entry.state.trusted === null || entry.source.type === 'workspace') continue
    const file = join(packageDir(dataDir, profile, id), 'package.json')
    if (!existsSync(file)) continue
    verify(id, entry)
    addVerifiedBundles(catalog, id, file)
  }
  return Object.freeze(catalog)
}

/** Same installed identity checks as the offline reader, without blocking the daemon on file IO. */
export async function readInstalledBundlesAsync(
  lock: Lockfile,
  dataDir: string,
  profile: string,
): Promise<BundleCatalog> {
  const catalog: Record<string, BundleCatalog[string]> = Object.create(null)
  const verify = defaultVerifyIntegrityAsync(dataDir, profile)
  for (const [id, entry] of Object.entries(lock.packages)) {
    if (!entry.state.enabled || entry.state.trusted === null || entry.source.type === 'workspace') continue
    const file = join(packageDir(dataDir, profile, id), 'package.json')
    if (!existsSync(file)) continue
    await verify(id, entry)
    addVerifiedBundles(catalog, id, file)
  }
  return Object.freeze(catalog)
}

/** Inspect the selected immutable sources at new-session admission, including hot-installed bundles. */
export async function readRuntimeBundles(sources: readonly RuntimePluginSnapshot[]): Promise<BundleCatalog> {
  const catalog: Record<string, BundleCatalog[string]> = Object.create(null)
  for (const source of sources) {
    const { snapshot } = source
    if (
      !source.trusted ||
      (await verifiedDirectoryDigestAsync(snapshot.directory, snapshot)) !== snapshot.treeIntegrity
    )
      throw new Error('E_COMPOSITION_BUNDLE_INTEGRITY: bundle source is not verified')
    addVerifiedBundles(catalog, snapshot.packageId, join(snapshot.directory, 'package.json'))
  }
  return Object.freeze(catalog)
}
