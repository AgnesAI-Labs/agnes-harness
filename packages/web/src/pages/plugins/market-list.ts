import type { PackageCatalogDescriptor } from '@agnes/protocol'
import { discoverableAgent } from '@agnes/web-admin/agents'
import type { PluginView } from './admin-view.js'
import { compareSemver, resolveCommunityInstallState } from './community-install-state.js'
import { type CommunityRepository, communityText } from './community-market.js'
import { matchesPluginFilters, type PluginSource, pluginSource } from './plugins-tab.js'
export function repositoryKey(row: CommunityRepository) {
  return `community:${typeof row.id === 'string' ? row.id : row.name || row.fullName}`
}

type State = PluginView['state']
type Filters = { source: PluginSource | ''; kind: PluginView['kind']; unknown: boolean }
export function catalogGroups({
  catalog,
  installed,
  source,
  kind,
  unknown,
}: Pick<State, 'catalog' | 'installed'> & Filters) {
  const grouped = new Map<string, PackageCatalogDescriptor[]>()
  if (!unknown)
    for (const row of catalog) {
      if (
        row.metadata?.exampleOf ||
        !discoverableAgent(row, installed) ||
        !matchesPluginFilters(row, source, kind)
      )
        continue
      const key = `${pluginSource(row)}:${row.id}`
      const versions = grouped.get(key)
      if (versions) versions.push(row)
      else grouped.set(key, [row])
    }
  return [...grouped.values()]
}
export function communityRows({
  items,
  source,
  query,
  kind,
  unknown,
  locale,
}: Filters & { items: readonly CommunityRepository[] | undefined; query: string; locale: string }) {
  const keyword = query.toLowerCase()
  return !source || source === 'community'
    ? (items ?? []).filter((row) => {
        const version = row.versions?.[0]
        const provides = version && 'compatibility' in version ? version.provides : undefined
        if (unknown ? provides !== undefined : kind && !provides?.includes(kind)) return false
        return `${row.id} ${row.name ?? ''} ${communityText(row.title, locale)} ${communityText(row.summary, locale)} ${row.fullName} ${row.description} ${row.author ?? ''}`
          .toLowerCase()
          .includes(keyword)
      })
    : []
}
export function marketEntries(
  groups: ReturnType<typeof catalogGroups>,
  community: ReturnType<typeof communityRows>,
  installedById: ReadonlyMap<string, State['installed'][number]>,
  communityCompatibilityKnown: boolean,
  filtered: boolean,
) {
  const communityInstallStates = new Map(
    community.map((row) => [
      row.id,
      resolveCommunityInstallState(row, installedById.get(String(row.id)), {
        compatibilityKnown: communityCompatibilityKnown,
      }),
    ]),
  )
  const packages = groups.map((group) => {
    const item = group[0]!
    const origin = pluginSource(item)
    const current = installedById.get(item.id)
    const installedVersion = current && pluginSource(current) === origin ? current.version : undefined
    const upgrades = installedVersion
      ? group.filter(
          (candidate) =>
            candidate.compatibility !== 'unsupported' &&
            compareSemver(candidate.version, installedVersion) === 1,
        )
      : []
    let upgrade: string | undefined
    for (const candidate of upgrades) {
      if (!upgrade || compareSemver(candidate.version, upgrade) === 1) upgrade = candidate.version
    }
    // The host catalog and community index may offer different versions of the same package.
    const key = `${origin === 'community' ? 'catalog-community' : origin}:${item.id}`
    return { key, group, upgrades, upgrade, installedVersion }
  })
  const repositories = community.map((row) => {
    const state = communityInstallStates.get(row.id)
    const upgrade =
      state?.kind === 'update-available' && !state.incompatible ? state.latestVersion : undefined
    return {
      key: repositoryKey(row),
      row,
      upgrade,
    }
  })
  // Let users discover both sources on the first screen. Keep each source's order
  // and preserve the catalog order for search, filters and update results.
  const ordered: ((typeof packages)[number] | (typeof repositories)[number])[] = []
  if (filtered) ordered.push(...packages, ...repositories)
  else {
    for (let i = 0; i < Math.max(packages.length, repositories.length); i++) {
      const local = packages[i]
      const indexed = repositories[i]
      if (local) ordered.push(local)
      if (indexed) ordered.push(indexed)
    }
  }
  return { entries: new Map(ordered.map((entry) => [entry.key, entry])), communityInstallStates }
}
export function marketResults(
  entries: ReturnType<typeof marketEntries>['entries'],
  pins: readonly string[],
  favoritesOnly: boolean,
  updatesOnly: boolean,
  featured: ReadonlySet<string>,
) {
  const all = [...entries.values()]
  const saved = pins.flatMap((key) => {
    const entry = entries.get(key)
    return entry ? [entry] : []
  })
  // Move only matching cards, preserving the existing order of every other result.
  const promoted = Array.from(featured).flatMap((key) => {
    const entry = entries.get(key)
    return entry ? [entry] : []
  })
  const visible = favoritesOnly
    ? saved
    : promoted.length
      ? [...promoted, ...all.filter((entry) => !featured.has(entry.key))]
      : all
  const updates = visible.filter((entry) => entry.upgrade)
  return {
    remaining: updatesOnly ? updates : visible,
    favoriteCount: updatesOnly ? saved.filter((entry) => entry.upgrade).length : saved.length,
    discoverCount: updatesOnly ? all.filter((entry) => entry.upgrade).length : all.length,
    updateCount: updates.length,
  }
}
