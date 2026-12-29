import type { PackageCatalogPage } from '../gen/ts/package-admin.js'

/** Check the negotiated indexed shape after the catalog page has passed structural validation. */
export function validatePackageCatalogSnapshotVersion(page: PackageCatalogPage, version: 2 | 3 | 4): boolean {
  if (
    version !== 4 &&
    (page.communityIndex?.featured !== undefined || page.communityIndex?.showcases !== undefined)
  )
    return false
  return (
    page.communityIndex?.items.every(
      (item) => item.versions?.every((release) => 'compatibility' in release === (version !== 2)) ?? true,
    ) ?? true
  )
}
