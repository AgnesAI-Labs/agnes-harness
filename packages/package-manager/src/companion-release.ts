import { join } from 'node:path'
import { checkedArchiveClientTree, type VerifiedClientTree } from './client-release.js'
import { hashDirectory, isVerifiedPackageManifest, withFreshDigests } from './directory-digest.js'
import { freezeData, readStaticJson } from './integrity.js'
import { type InstalledPackage, isRuntimePackageEligible } from './inventory.js'
import { parseAgnesPluginEntries } from './plugin-manifest.js'

/** Host release policy. The GitHub repository is the market's lowercase owner/name. */
export type ApprovedCompanionRelease = Readonly<{
  packageId: string
  repository: string
  commit: string
  version: string
  integrity: string
  treeIntegrity: string
  capabilityHash: string
  rowId: string
  exportName: string
  companion: 'skypilot'
}>

export const APPROVED_COMPANION_RELEASES: readonly ApprovedCompanionRelease[] = freezeData([])

/** Recheck the exact reviewed tree and its in-process owner for each grant or projection. */
export function approvedCompanionRelease(
  candidate: VerifiedClientTree,
  approved: readonly ApprovedCompanionRelease[] = APPROVED_COMPANION_RELEASES,
): ApprovedCompanionRelease | undefined {
  const { source, directory, treeIntegrity } = candidate
  if (source?.type !== 'git') return undefined
  const release = approved.find(
    (item) =>
      item.packageId === candidate.packageId &&
      item.version === candidate.version &&
      item.integrity === candidate.integrity &&
      item.treeIntegrity === treeIntegrity &&
      item.capabilityHash === candidate.capabilityHash &&
      /^[a-f0-9]{40}$/.test(item.commit) &&
      source.ref === `git:https://github.com/${item.repository}.git#${item.commit}`,
  )
  if (!release) return undefined
  try {
    if (withFreshDigests(() => hashDirectory(directory, { exclude: [] })) !== treeIntegrity) return undefined
    if (!checkedArchiveClientTree(candidate)) return undefined
    const manifest = readStaticJson(join(directory, 'package.json'), (bytes) => {
      if (!isVerifiedPackageManifest(directory, treeIntegrity, bytes)) throw new Error('Manifest changed')
    })
    const rows = parseAgnesPluginEntries(
      candidate.packageId,
      (manifest.agnes as { plugins?: unknown }).plugins,
    )
    const row = rows.find((row) => row.id === release.rowId && row.export === release.exportName)
    if (
      row?.runtime === 'in-process' &&
      row.capabilities?.managedServices?.some(
        (service) =>
          service.id === release.companion &&
          service.scope === 'profile' &&
          service.artifact.kind === 'in-process',
      )
    )
      return release
  } catch {
    return undefined
  }
}

export function installedCompanionRelease(
  pkg: InstalledPackage,
  approved: readonly ApprovedCompanionRelease[] = APPROVED_COMPANION_RELEASES,
): ApprovedCompanionRelease | undefined {
  const { entry, directory } = pkg
  if (!directory || !entry.treeIntegrity || pkg.localFailure !== undefined || !isRuntimePackageEligible(pkg))
    return undefined
  return approvedCompanionRelease(
    {
      packageId: pkg.id,
      directory,
      source: entry.source,
      version: entry.version,
      integrity: entry.integrity,
      treeIntegrity: entry.treeIntegrity,
      capabilityHash: pkg.capabilityHash,
      contributions: pkg.contributions,
    },
    approved,
  )
}
