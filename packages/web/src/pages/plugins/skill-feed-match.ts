import type { SkillDescriptor } from '@agnes/protocol'
import type { SkillFeedEntry } from '@agnes/resource-control-web/types'

function compareVersions(left: string, right: string): number {
  const normA = left.trim().replace(/^v/i, '')
  const normB = right.trim().replace(/^v/i, '')
  const [coreA = '', preA = ''] = normA.split('-', 2)
  const [coreB = '', preB = ''] = normB.split('-', 2)
  const a = coreA.split('.').map((part) => Number.parseInt(part, 10))
  const b = coreB.split('.').map((part) => Number.parseInt(part, 10))
  const len = Math.max(a.length, b.length)
  for (let i = 0; i < len; i += 1) {
    const x = Number.isFinite(a[i]) ? (a[i] ?? 0) : 0
    const y = Number.isFinite(b[i]) ? (b[i] ?? 0) : 0
    if (x !== y) return x - y
  }
  if (preA === preB) return 0
  if (!preA) return 1
  if (!preB) return -1
  return preA.localeCompare(preB)
}

const MARKET_SKILL_VERSIONS_KEY = 'agnes:market-skill-versions'

function readVersionMap(): Record<string, string> {
  try {
    const raw = window.localStorage.getItem(MARKET_SKILL_VERSIONS_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return parsed as Record<string, string>
  } catch {
    return {}
  }
}

/** Remember the installed market version for a Skill so later reads can surface updates. */
export function recordMarketSkillVersion(
  entryId: string,
  version: string | undefined,
  resourceId?: string,
): void {
  if (!version) return
  try {
    const map = readVersionMap()
    map[entryId.toLocaleLowerCase()] = version
    if (resourceId) map[resourceId.toLocaleLowerCase()] = version
    window.localStorage.setItem(MARKET_SKILL_VERSIONS_KEY, JSON.stringify(map))
  } catch {
    // Storage unavailability never blocks skill installation.
  }
}

export function readMarketSkillVersion(entryId: string, resourceId?: string): string | undefined {
  const map = readVersionMap()
  return (resourceId ? map[resourceId.toLocaleLowerCase()] : undefined) ?? map[entryId.toLocaleLowerCase()]
}

export function skillNeedsUpdate(
  entry: SkillFeedEntry,
  installedSkill: SkillDescriptor | undefined,
): boolean {
  if (installedSkill?.sourceIdentity.scope !== 'user') return false
  if (!entry.version || !entry.source) return false
  const installedVersion = readMarketSkillVersion(entry.id, installedSkill.resourceId)
  if (!installedVersion) return false
  return compareVersions(entry.version, installedVersion) > 0
}

function frontmatterName(content: string | undefined): string | undefined {
  if (!content) return undefined
  const header = /^---\r?\n([\s\S]{0,16384}?)^---[ \t]*(?:\r?\n|$)/m.exec(content)
  const match = header?.[1] ? /^name:[ \t]*(.+?)[ \t]*$/m.exec(header[1]) : null
  const raw = match?.[1]?.trim()
  if (!raw) return undefined
  return raw.replace(/^(['"])(.*)\1$/, '$2').trim() || undefined
}

/** Match an installed runtime Skill back to its published market entry. */
export function indexSkillFeed(feed: readonly SkillFeedEntry[]) {
  const entries = new Map<string, SkillFeedEntry>()
  for (const entry of feed) {
    entries.set(entry.id.toLocaleLowerCase(), entry)
    entries.set(entry.name.toLocaleLowerCase(), entry)
    const runtimeName = frontmatterName(entry.content)?.toLocaleLowerCase()
    if (runtimeName && !entries.has(runtimeName)) entries.set(runtimeName, entry)
  }
  return (skill: SkillDescriptor): SkillFeedEntry | undefined =>
    entries.get(skill.name.toLocaleLowerCase()) ??
    entries.get(skill.resourceId.split('/').pop()?.toLocaleLowerCase() ?? '')
}

/** Find the installed runtime Skill corresponding to a published market entry. */
export function buildInstalledSkillLookup(
  installed: readonly SkillDescriptor[],
  feed: readonly SkillFeedEntry[],
) {
  const byName = new Map<string, SkillDescriptor>(
    installed.map((skill) => [skill.name.toLocaleLowerCase(), skill]),
  )
  const entryFor = indexSkillFeed(feed)
  const byEntryId = new Map<string, SkillDescriptor>()
  for (const skill of installed) {
    const matched = entryFor(skill)
    if (matched) byEntryId.set(matched.id.toLocaleLowerCase(), skill)
  }
  return (entry: SkillFeedEntry): SkillDescriptor | undefined => {
    const direct = byEntryId.get(entry.id.toLocaleLowerCase())
    if (direct) return direct
    const byId = byName.get(entry.id.toLocaleLowerCase()) ?? byName.get(entry.name.toLocaleLowerCase())
    if (byId) return byId
    const fm = frontmatterName(entry.content)?.toLocaleLowerCase()
    return fm ? byName.get(fm) : undefined
  }
}

export function skillFeedDisplayName(entry: SkillFeedEntry, locale: string): string {
  return locale === 'zh-CN' ? (entry.nameZh ?? entry.name) : entry.name
}

export function skillFeedDescription(entry: SkillFeedEntry, locale: string): string {
  return locale === 'zh-CN' ? (entry.descriptionZh ?? entry.description) : entry.description
}

export function skillFeedCategoryLabel(entry: SkillFeedEntry, locale: string): string {
  const label = entry.categoryLabel
  return (locale === 'zh-CN' ? label?.['zh-CN'] : label?.en) ?? label?.en ?? entry.category ?? ''
}

export function skillFeedExamples(entry: SkillFeedEntry, locale: string): readonly string[] {
  return locale === 'zh-CN' ? (entry.examplesZh ?? entry.examples ?? []) : (entry.examples ?? [])
}

export function skillFeedMatches(entry: SkillFeedEntry, term: string, locale: string): boolean {
  if (!term) return true
  return [
    entry.id,
    entry.name,
    entry.nameZh,
    entry.description,
    entry.descriptionZh,
    entry.categoryLabel?.en,
    entry.categoryLabel?.['zh-CN'],
  ]
    .filter(Boolean)
    .join(' ')
    .toLocaleLowerCase(locale)
    .includes(term)
}
