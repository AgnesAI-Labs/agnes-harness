import type { Semver } from '@agnes/extension-api'
import {
  type PackageCatalogDescriptor,
  type PackageCatalogListParams,
  type PackageCatalogPage,
  validatePackageCatalogSnapshotVersion,
} from '@agnes/protocol'
import {
  type CommunitySnapshot,
  projectCatalogCollections,
  projectCommunitySnapshot,
} from './community-catalog.js'

export function validCatalogProjection(
  params: Pick<PackageCatalogListParams, 'includeCommunity' | 'communityVersion'>,
  page: PackageCatalogPage,
): boolean {
  if (page.community !== undefined && params.includeCommunity !== true) return false
  if (page.communityIndex === undefined) return true
  if (params.communityVersion === 2) return validatePackageCatalogSnapshotVersion(page, 2)
  // The launcher may have negotiated v2 after the browser sent its request with a stale v3 context.
  return (
    params.communityVersion === 3 &&
    (validatePackageCatalogSnapshotVersion(page, 3) || validatePackageCatalogSnapshotVersion(page, 2))
  )
}

/** Stable ordering and literal metadata search shared by catalog reads. No acquisition ports. */
export function sortCatalog(entries: readonly PackageCatalogDescriptor[]): PackageCatalogDescriptor[] {
  return [...entries].sort((left, right) => {
    const a = `${left.id}\u0000${left.version}\u0000${left.sourceId}`
    const b = `${right.id}\u0000${right.version}\u0000${right.sourceId}`
    return a < b ? -1 : a > b ? 1 : 0
  })
}

export function queryCatalog(entries: readonly PackageCatalogDescriptor[], query?: string) {
  const needle = query?.toLowerCase()
  return sortCatalog(entries).filter((entry) => {
    if (!needle) return true
    const metadata = entry.metadata
    return [
      entry.id,
      metadata?.displayName,
      metadata?.summary,
      ...Object.values(metadata?.locales ?? {}).flatMap((value) => [value.displayName, value.summary]),
      ...entry.contributions.map((value) => value.id),
      ...(entry.presentation?.rows ?? []).flatMap((row) => [
        row.id,
        row.metadata?.displayName,
        row.metadata?.summary,
        ...Object.values(row.metadata?.locales ?? {}).flatMap((value) => [value.displayName, value.summary]),
      ]),
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase()
      .includes(needle)
  })
}

export function buildCatalogListPage(
  entries: readonly PackageCatalogDescriptor[],
  params: PackageCatalogListParams,
  community: CommunitySnapshot | undefined,
  daemonVersion: Semver | null,
): PackageCatalogPage {
  const visible = queryCatalog(entries, params.query)
  const start = params.cursor
    ? visible.findIndex((entry) => `${entry.id}@${entry.version}` === params.cursor) + 1
    : 0
  const limit = params.limit ?? 50
  const items = visible.slice(Math.max(0, start), Math.max(0, start) + limit)
  const last = items.at(-1)
  const collections = projectCatalogCollections(visible)
  return {
    items,
    nextCursor: last && start + items.length < visible.length ? `${last.id}@${last.version}` : null,
    ...(collections?.length ? { collections } : {}),
    ...(community && params.communityVersion !== undefined
      ? { communityIndex: projectCommunitySnapshot(community, params.communityVersion, daemonVersion) }
      : {}),
  }
}

export function buildCatalogRefreshPage(
  community: CommunitySnapshot | undefined,
  version: 2 | 3 | undefined,
  daemonVersion: Semver | null,
): PackageCatalogPage {
  return {
    items: [],
    nextCursor: null,
    ...(community && version !== undefined
      ? { communityIndex: projectCommunitySnapshot(community, version, daemonVersion) }
      : {}),
  }
}
