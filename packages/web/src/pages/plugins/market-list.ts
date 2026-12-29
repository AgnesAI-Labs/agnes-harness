import { type PackageCatalogDescriptor, resolvePluginMetadata } from '@agnes/protocol'
import { discoverableAgent } from '@agnes/web-admin/agents'
import type { PluginView } from './admin-view.js'
import { compareSemver, resolveCommunityInstallState } from './community-install-state.js'
import { type CommunityRepository, communityText } from './community-market.js'
import { marketDisplayName } from './market-presentation.js'
import { matchesPluginFilters, type PluginSource, pluginSource } from './plugins-tab.js'

function localizedValues(value: CommunityRepository['title'] | CommunityRepository['summary']): string[] {
  if (!value) return []
  if (typeof value === 'string') return [value]
  return Object.values(value).filter((item): item is string => typeof item === 'string' && item.length > 0)
}

function unscopedName(id: string): string | undefined {
  const slash = id.indexOf('/')
  return slash >= 0 && slash + 1 < id.length ? id.slice(slash + 1) : undefined
}

function lowerTerms(values: readonly (string | undefined)[]): string[] {
  return values.filter((value): value is string => Boolean(value)).map((value) => value.toLowerCase())
}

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
}: Filters & { items: readonly CommunityRepository[] | undefined; query: string }) {
  const keyword = query.trim().toLowerCase()
  return !source || source === 'community'
    ? (items ?? []).filter((row) => {
        const version = row.versions?.[0]
        const provides = version && 'compatibility' in version ? version.provides : undefined
        if (unknown ? provides !== undefined : kind && !provides?.includes(kind)) return false
        if (!keyword) return true
        return [
          typeof row.id === 'string' ? row.id : undefined,
          row.name,
          ...localizedValues(row.title),
          ...localizedValues(row.summary),
          row.fullName,
          row.description,
          row.author,
        ]
          .filter((value): value is string => typeof value === 'string' && value.length > 0)
          .join(' ')
          .toLowerCase()
          .includes(keyword)
      })
    : []
}

type MarketCatalogEntry = {
  key: string
  group: PackageCatalogDescriptor[]
  upgrades: PackageCatalogDescriptor[]
  upgrade: string | undefined
  installedVersion: string | undefined
}

type MarketCommunityEntry = {
  key: string
  row: CommunityRepository
  upgrade: string | undefined
}

type MarketLocale = Parameters<typeof resolvePluginMetadata>[1]

function searchRank(
  entry: MarketCatalogEntry | MarketCommunityEntry,
  keyword: string,
  locale: MarketLocale,
): { tier: number; offset: number } {
  let primary: string[]
  let secondary: string[]
  if ('group' in entry) {
    const item = entry.group[0]
    if (!item) return { tier: 4, offset: 0 }
    const purpose = resolvePluginMetadata(item.metadata, locale)
    const displayName = marketDisplayName(purpose?.displayName ?? item.id, purpose?.summary ?? '', locale)
    primary = lowerTerms([
      displayName,
      item.metadata?.displayName,
      ...Object.values(item.metadata?.locales ?? {}).map((value) => value.displayName),
      item.id,
      unscopedName(item.id),
    ])
    secondary = lowerTerms(item.contributions.map((value) => value.id))
  } else {
    const { row } = entry
    const description = communityText(row.summary, locale) || row.description || ''
    const displayName = marketDisplayName(
      communityText(row.title, locale) || row.name || row.fullName,
      description,
      locale,
    )
    const idText = typeof row.id === 'string' ? row.id : undefined
    primary = lowerTerms([
      displayName,
      ...localizedValues(row.title),
      row.name,
      idText,
      row.name ? unscopedName(row.name) : undefined,
      idText ? unscopedName(idText) : undefined,
    ])
    secondary = lowerTerms([row.author, row.fullName])
  }
  if (primary.some((text) => text === keyword)) return { tier: 0, offset: 0 }
  if (primary.some((text) => text.startsWith(keyword))) return { tier: 1, offset: 0 }
  let minOffset = Number.POSITIVE_INFINITY
  for (const text of primary) {
    const index = text.indexOf(keyword)
    if (index >= 0 && index < minOffset) minOffset = index
  }
  if (minOffset < Number.POSITIVE_INFINITY) return { tier: 2, offset: minOffset }
  if (secondary.some((text) => text.includes(keyword))) return { tier: 3, offset: 0 }
  return { tier: 4, offset: 0 }
}

export function marketEntries(
  groups: ReturnType<typeof catalogGroups>,
  community: ReturnType<typeof communityRows>,
  installedById: ReadonlyMap<string, State['installed'][number]>,
  communityCompatibilityKnown: boolean,
  filtered: boolean,
  query = '',
  locale: MarketLocale = 'en',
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
  // and preserve the catalog order for filter/update views; rank by match relevance when searching.
  const ordered: (MarketCatalogEntry | MarketCommunityEntry)[] = []
  if (filtered) ordered.push(...packages, ...repositories)
  else {
    for (let i = 0; i < Math.max(packages.length, repositories.length); i++) {
      const local = packages[i]
      const indexed = repositories[i]
      if (local) ordered.push(local)
      if (indexed) ordered.push(indexed)
    }
  }
  const keyword = query.trim().toLowerCase()
  if (keyword) {
    const ranks = new Map(ordered.map((entry) => [entry.key, searchRank(entry, keyword, locale)]))
    ordered.sort((left, right) => {
      const a = ranks.get(left.key)
      const b = ranks.get(right.key)
      if (!a || !b) return 0
      return a.tier - b.tier || a.offset - b.offset
    })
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
