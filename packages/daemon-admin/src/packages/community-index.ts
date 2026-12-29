import { type PackageCollectionSummary, validateAgainst, validatePackageAdminData } from '@agnes/protocol'
import {
  PackageCollectionSummary as PackageCollectionSummarySchema,
  PackageCommunityProvides,
  PackageCommunityPublishTimestamp,
  PackageMarketShowcase,
} from '@agnes/protocol/gen/package-admin'
import {
  type CommunityItem,
  type CommunityVersion,
  itemProvides,
  MAX_COLLECTION_MEMBERS,
  projectCatalogCollections,
  projectCommunitySnapshot,
  readAghEngine,
} from './community-catalog.js'

/** Listing permits discovery only; it does not identify a publisher as official or authorize installation. */
export const COMMUNITY_INDEX_URL = 'https://agnesai-labs.github.io/agh-plugin-market/index.json'

// A host key can only match an existing official/built-in card in this client's catalog.
const officialKey = /^official:(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/

function githubRepository(value: unknown): string {
  if (typeof value !== 'string') throw new Error('invalid repository URL')
  const match = /^https:\/\/github\.com\/([a-z0-9][a-z0-9-]{0,38})\/([a-z0-9_.-]{1,100})\/?$/i.exec(value)
  if (!match) throw new Error('invalid repository URL')
  const name = (match[2] ?? '').replace(/\.git$/i, '')
  if (!name || name === '.' || name === '..') throw new Error('invalid repository name')
  return `${match[1]}/${name}`.toLowerCase()
}

function localized(value: unknown): CommunityItem['summary'] {
  if (value === undefined) return undefined
  if (typeof value === 'string') return value
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid text')
  if (Object.values(value).some((text) => typeof text !== 'string')) throw new Error('invalid text')
  return value as Record<string, string>
}

function plainLocalized(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (Object.values(record).some((text) => typeof text !== 'string')) return undefined
  const map = record as Record<string, string>
  return map.en ?? Object.values(map)[0]
}

function declaredCollections(raw: unknown, knownNames: ReadonlySet<string>): PackageCollectionSummary[] {
  if (!Array.isArray(raw)) return []
  const result: PackageCollectionSummary[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const row = entry as Record<string, unknown>
    const name = plainLocalized(row.name)
    const description = row.description === undefined ? undefined : plainLocalized(row.description)
    const memberIds = Array.isArray(row.memberIds)
      ? [
          ...new Set(
            row.memberIds.filter((id): id is string => typeof id === 'string' && knownNames.has(id)),
          ),
        ].slice(0, MAX_COLLECTION_MEMBERS)
      : []
    const candidate = {
      id: row.id,
      name,
      ...(description === undefined ? {} : { description }),
      provides: row.provides,
      memberIds,
      ...(typeof row.curated === 'boolean' ? { curated: row.curated } : {}),
    }
    const checked = validateAgainst<PackageCollectionSummary>(PackageCollectionSummarySchema, candidate)
    if (checked.ok) result.push(checked.value)
  }
  return result
}

/** Project the complete format-1 index, including optional/synthesized collections without truncation. */
export function indexedCommunityCatalog(value: unknown): {
  items: CommunityItem[]
  featured?: string[]
  showcases?: PackageMarketShowcase[]
  collections?: PackageCollectionSummary[]
} {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid index')
  const index = value as Record<string, unknown>
  if (index.format !== 1 || !Array.isArray(index.plugins)) throw new Error('invalid index')
  const names = new Set<string>()
  const items = index.plugins.map((entry): CommunityItem => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('invalid entry')
    const row = entry as Record<string, unknown>
    const repository = row.repository as Record<string, unknown> | undefined
    if (typeof row.name !== 'string' || !row.name || row.name.length > 214 || names.has(row.name))
      throw new Error('invalid package name')
    names.add(row.name)
    const fullName = githubRepository(repository?.url)
    if (!Array.isArray(row.versions) || !row.versions.length) throw new Error('invalid versions')
    const versions = new Set<string>()
    const sources = row.versions.map((version): CommunityVersion => {
      if (!version || typeof version !== 'object' || Array.isArray(version))
        throw new Error('invalid version')
      const record = version as Record<string, unknown>
      const source = record.source as Record<string, unknown> | undefined
      if (
        typeof record.version !== 'string' ||
        !record.version ||
        record.version.length > 128 ||
        versions.has(record.version) ||
        source?.type !== 'git' ||
        githubRepository(source.url) !== fullName ||
        typeof source.commit !== 'string' ||
        !/^[a-f0-9]{40}$/i.test(source.commit)
      )
        throw new Error('invalid source')
      versions.add(record.version)
      const provides =
        record.provides === undefined
          ? undefined
          : validateAgainst<PackageCommunityProvides>(PackageCommunityProvides, record.provides)
      const publishTimestamp =
        record.publishTimestamp === undefined
          ? undefined
          : validateAgainst<PackageCommunityPublishTimestamp>(
              PackageCommunityPublishTimestamp,
              record.publishTimestamp,
            )
      return {
        version: record.version,
        source: {
          type: 'git',
          ref: `git:https://github.com/${fullName}.git#${source.commit.toLowerCase()}`,
        },
        ...(provides?.ok ? { provides: provides.value } : {}),
        ...(publishTimestamp?.ok ? { publishTimestamp: publishTimestamp.value } : {}),
        aghEngine: readAghEngine(record.engines),
      }
    })
    const summary = localized(row.description)
    const title = localized(row.title)
    if (row.author !== undefined && typeof row.author !== 'string') throw new Error('invalid author')
    return {
      id: row.name,
      name: row.name,
      fullName,
      description:
        typeof summary === 'string' ? summary : (summary?.en ?? Object.values(summary ?? {})[0] ?? ''),
      ...(summary === undefined ? {} : { summary }),
      ...(title === undefined ? {} : { title }),
      author: (row.author as string | undefined) ?? fullName.split('/')[0]!,
      versions: sources,
    }
  })
  // Only the official index controls placement. Ignore a broken selection without losing the catalog.
  const metadata = index.metadata as Record<string, unknown> | null
  const showcases: PackageMarketShowcase[] = []
  const seen = new Set<string>()
  if (Array.isArray(metadata?.showcases)) {
    for (const value of metadata.showcases) {
      if (!value || typeof value !== 'object') continue
      // The factory uses this marker to preserve manual edits. It is not client data.
      const { factoryDigest: _marker, ...presentation } = value
      const row = validateAgainst<PackageMarketShowcase>(PackageMarketShowcase, presentation)
      if (!row.ok || !names.has(row.value.id) || seen.has(row.value.id)) continue
      seen.add(row.value.id)
      showcases.push(row.value)
    }
  }
  const selection = metadata?.featured
  const featured =
    Array.isArray(selection) &&
    selection.length > 0 &&
    selection.every(
      (id) =>
        typeof id === 'string' &&
        (id.startsWith('official:') ? id.length <= 223 && officialKey.test(id) : names.has(id)),
    ) &&
    new Set(selection).size === selection.length
      ? ([...selection] as string[])
      : undefined
  const collections = projectCatalogCollections(
    items.map((item) => ({ id: item.id, provides: itemProvides(item) })),
    declaredCollections(index.collections, names),
  )
  const catalog = {
    items,
    ...(featured ? { featured } : {}),
    ...(showcases.length ? { showcases } : {}),
    ...(collections?.length ? { collections } : {}),
  }
  const snapshot = {
    state: 'ready' as const,
    lastSuccessAt: null,
    nextAttemptAt: null,
    error: null,
    totalReported: items.length,
    ...catalog,
  }
  if (
    !validatePackageAdminData('PackageCatalogPage', {
      items: [],
      nextCursor: null,
      communityIndex: projectCommunitySnapshot(snapshot, 2),
    }).ok ||
    !validatePackageAdminData('PackageCatalogPage', {
      items: [],
      nextCursor: null,
      communityIndex: projectCommunitySnapshot(snapshot, 4),
    }).ok
  )
    throw new Error('invalid index projection')
  return catalog
}

/** Project the complete format-1 index, without topic searches or entry-count truncation. */
export function indexedCommunityPlugins(value: unknown): CommunityItem[] {
  return indexedCommunityCatalog(value).items
}
