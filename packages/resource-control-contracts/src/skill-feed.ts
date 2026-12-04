/**
 * The published Skill list (`skills-manifest.json`) as an installable catalog.
 */

export type SkillFeedSource = Readonly<{ type: 'url' | 'file'; ref: string }>

export type SkillFeedCategoryLabel = Readonly<{ en?: string; 'zh-CN'?: string }>

export type SkillFeedStatus = 'ok' | 'empty' | 'failed'

export type SkillFeedEntry = Readonly<{
  id: string
  name: string
  nameZh?: string
  description: string
  descriptionZh?: string
  category?: string
  categoryLabel?: SkillFeedCategoryLabel
  version?: string
  author?: string
  content?: string
  examples?: readonly string[]
  examplesZh?: readonly string[]
  supportingFiles?: readonly string[]
  recommendCards?: readonly string[]
  sort?: number
  source?: SkillFeedSource
}>

const MAX_ENTRIES = 500
const MAX_TEXT = 1024
const MAX_CONTENT = 64 * 1024
const MAX_EXAMPLES = 8
const MAX_EXAMPLE = 200
const MAX_FILES = 64
const MAX_RECOMMENDED_CARDS = 8
const SKILL_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/
const CARD_ID = /^[a-z][a-z0-9._-]{0,63}$/

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const text = (value: unknown, max = MAX_TEXT): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value.trim().slice(0, max) : undefined

const texts = (value: unknown, maxCount = MAX_EXAMPLES, maxLen = MAX_EXAMPLE): readonly string[] =>
  Array.isArray(value)
    ? value
        .filter((item): item is string => typeof item === 'string' && item.trim() !== '')
        .slice(0, maxCount)
        .map((item) => item.trim().slice(0, maxLen))
    : []

/** A published standalone archive sits in `skills-data-zips` beside the manifest. */
export function publishedSkillArchiveSource(id: string, manifest: URL): SkillFeedSource | undefined {
  if (manifest.protocol !== 'https:' || !SKILL_ID.test(id)) return undefined
  const zip = new URL(`skills-data-zips/${encodeURIComponent(id)}.zip`, manifest)
  return { type: 'url', ref: `url:${zip.href}` }
}

/** Validate BFF display data before a browser renders or forwards an installation source. */
export function isSkillFeedEntry(value: unknown): value is SkillFeedEntry {
  if (
    !record(value) ||
    typeof value.id !== 'string' ||
    !SKILL_ID.test(value.id) ||
    typeof value.name !== 'string' ||
    typeof value.description !== 'string'
  )
    return false
  if (
    ['nameZh', 'descriptionZh', 'category', 'version', 'author', 'content'].some(
      (key) => value[key] !== undefined && typeof value[key] !== 'string',
    )
  )
    return false
  if (
    ['examples', 'examplesZh', 'supportingFiles', 'recommendCards'].some(
      (key) =>
        value[key] !== undefined &&
        (!Array.isArray(value[key]) || !(value[key] as unknown[]).every((item) => typeof item === 'string')),
    )
  )
    return false
  const label = value.categoryLabel
  if (
    label !== undefined &&
    (!record(label) ||
      ['en', 'zh-CN'].some((key) => label[key] !== undefined && typeof label[key] !== 'string'))
  )
    return false
  const source = value.source
  return (
    source === undefined ||
    (record(source) &&
      typeof source.ref === 'string' &&
      ((source.type === 'file' && source.ref.startsWith('file:')) ||
        (source.type === 'url' && source.ref.startsWith('url:https://'))))
  )
}

const readCategoryLabel = (value: Record<string, unknown>): SkillFeedCategoryLabel | undefined => {
  const en = text(value.category_name, 128)
  const zh = text(value.category_name_zh, 128)
  if (!en && !zh) return undefined
  return { ...(en ? { en } : {}), ...(zh ? { 'zh-CN': zh } : {}) }
}

function readRecommendCards(raw: unknown): readonly string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const ids = new Set<string>()
  for (const value of raw) {
    const id = typeof value === 'string' ? value.trim() : ''
    if (CARD_ID.test(id) && ids.size < MAX_RECOMMENDED_CARDS) ids.add(id)
  }
  return ids.size > 0 ? [...ids] : undefined
}

/**
 * `skills-manifest.json` is either the `skills` array itself or an object carrying it.
 */
export function parseSkillFeed(
  raw: unknown,
  sourceFor: (id: string) => SkillFeedSource | undefined,
  warn?: (message: string) => void,
): readonly SkillFeedEntry[] {
  const items = Array.isArray(raw) ? raw : record(raw) && Array.isArray(raw.skills) ? raw.skills : undefined
  if (!items || items.length > MAX_ENTRIES) throw new Error('Invalid or oversized Skill list')
  const seen = new Set<string>()
  const entries: SkillFeedEntry[] = []
  for (const value of items.slice(0, MAX_ENTRIES)) {
    if (!record(value)) continue
    const id = typeof value.id === 'string' ? value.id.trim() : undefined
    if (!id || !SKILL_ID.test(id) || seen.has(id)) continue
    const name = text(value.name, 128) ?? id
    const description = text(value.description) ?? name
    seen.add(id)
    const source = value.hasSupporting === true ? sourceFor(id) : undefined
    const nameZh = text(value.name_zh, 128)
    const descriptionZh = text(value.description_zh)
    const category = text(value.category, 128)
    const label = readCategoryLabel(value)
    const version = text(value.version, 64)
    const author = text(value.author, 128)
    const content = text(value.content, MAX_CONTENT)
    const examples = texts(value.examples)
    const examplesZh = texts(value.examples_zh)
    const supportingFiles = texts(value.supportingFiles, MAX_FILES, 240)
    const recommendCards = readRecommendCards(value.recommend_cards)
    const sort =
      typeof value.sort === 'number' && Number.isInteger(value.sort) && value.sort > 0
        ? value.sort
        : undefined
    entries.push({
      id,
      name,
      description,
      ...(nameZh ? { nameZh } : {}),
      ...(descriptionZh ? { descriptionZh } : {}),
      ...(category ? { category } : {}),
      ...(label ? { categoryLabel: label } : {}),
      ...(version ? { version } : {}),
      ...(author ? { author } : {}),
      ...(content ? { content } : {}),
      ...(examples.length ? { examples } : {}),
      ...(examplesZh.length ? { examplesZh } : {}),
      ...(supportingFiles.length ? { supportingFiles } : {}),
      ...(recommendCards ? { recommendCards } : {}),
      ...(sort === undefined ? {} : { sort }),
      ...(source ? { source } : {}),
    })
  }
  if (items.length > 0 && entries.length === 0) throw new Error('Skill list has no valid entries')
  if (entries.length < items.length) warn?.('Invalid or duplicate Skill entries skipped')
  return entries
}
