import { CLIENT_MAX_TOTAL_BYTES, CLIENT_RESOURCE_MAX_TOTAL_BYTES } from '@agnes/package-manager'
import type { ClientModuleListAdditiveResult } from '@agnes/protocol'
import { type PackageState, type Retained, sameAsset, type VerifiedAsset } from './client-module-snapshots.js'
import { type ClientRegistryPackage, modulesForContributionRows } from './contribution-roster.js'

type AssetUsage = Readonly<{ bytes: number; codeBytes: number }>

export function measureAssetAddition(
  records: readonly VerifiedAsset[],
  manifest: ReadonlyMap<string, VerifiedAsset>,
  usage: AssetUsage,
): AssetUsage | undefined {
  let fileCount = manifest.size
  let { bytes, codeBytes } = usage
  for (const file of records) {
    const prior = manifest.get(file.path)
    if (prior) {
      if (!sameAsset(prior, file)) return undefined
      continue
    }
    fileCount++
    bytes += file.bytes
    if (/\.(?:js|mjs|css|map)$/.test(file.path)) codeBytes += file.bytes
  }
  if (fileCount > 4096 || bytes > CLIENT_RESOURCE_MAX_TOTAL_BYTES || codeBytes > CLIENT_MAX_TOTAL_BYTES)
    return undefined
  return { bytes, codeBytes }
}

export function mergeAssetRecords(rows: readonly (readonly VerifiedAsset[])[]) {
  const records = new Map<string, VerifiedAsset>()
  for (const files of rows) for (const file of files) records.set(file.path, file)
  return records
}

export function singleActiveRevision(
  active: ReadonlyMap<string, Readonly<{ packageId: string; revision: string }>>,
  packageId: string,
): string | undefined {
  const revisions = new Set<string>()
  for (const row of active.values()) if (row.packageId === packageId) revisions.add(row.revision)
  return revisions.size === 1 ? [...revisions][0] : undefined
}

export function selectRosterRows(
  rows: ClientModuleListAdditiveResult['rows'],
  modules: ClientModuleListAdditiveResult['modules'],
  aliases: Readonly<Record<string, string>>,
  allowedRows: ReadonlySet<string>,
) {
  const selectedRows = rows.filter((row) => allowedRows.has(row.rowId))
  const aliasTargets = new Set(
    selectedRows.filter((row) => row.documentAdmission?.kind !== 'approved-additive').map((row) => row.rowId),
  )
  const selectedModules = modulesForContributionRows(modules, selectedRows)
  const selectedAliases = Object.fromEntries(
    Object.entries(aliases).filter(([, target]) => aliasTargets.has(target)),
  )
  return { rows: selectedRows, modules: selectedModules, aliases: selectedAliases }
}

export const RETAINED_SNAPSHOT_LIMIT = 8

export function retainForGrace(revision: string, nowMs: number, retentionMs: number): Retained {
  return { revision, expiresAt: new Date(nowMs + retentionMs).toISOString() }
}

export function retainCurrentRevision(
  current: string | undefined,
  retainedCount: number,
  references: ReadonlySet<string> | undefined,
  installed: Pick<ClientRegistryPackage, 'enabled' | 'entry'> | undefined,
): string | undefined {
  if (!current) return undefined
  if (references?.has(current) || retainedCount >= RETAINED_SNAPSHOT_LIMIT) return current
  return installed?.enabled && installed.entry.integrity === current ? current : undefined
}

export function snapshotRevisions(item: PackageState): ReadonlySet<string> {
  return new Set([...(item.current ? [item.current] : []), ...item.retained.map(({ revision }) => revision)])
}

export function reportableRetained(retained: readonly Retained[]) {
  return retained.filter(
    (item): item is Readonly<{ revision: string; expiresAt: string }> => item.expiresAt !== undefined,
  )
}

export function publishedPackageState(
  prior: PackageState,
  selectedRevision: string,
  retained: readonly Retained[],
  declarations: NonNullable<PackageState['declarations']>[string],
  aliases: Readonly<Record<string, string>>,
): PackageState {
  return {
    current: selectedRevision,
    retained,
    declarations: { ...prior.declarations, [selectedRevision]: declarations },
    ...(Object.keys(aliases).length ? { rowAliases: aliases } : {}),
  }
}
