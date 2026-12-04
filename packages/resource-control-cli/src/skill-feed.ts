import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { marketplaceSkillDocument, remoteCatalogBase } from '@agnes/daemon'
import {
  parseSkillFeed,
  publishedSkillArchiveSource,
  type SkillFeedEntry,
  type SkillFeedSource,
  type SkillFeedStatus,
} from '@agnes/resource-control-contracts/skill-feed'

const REFRESH_MS = 10 * 60_000
const RETRY_MS = 60_000
const READ_TIMEOUT_MS = 31_000

export type SkillFeedRead = Readonly<{
  entries: readonly SkillFeedEntry[]
  status: SkillFeedStatus
}>

/** Resolve `skills-data-zips/<id>.zip` next to the manifest for either `http(s):` or `file:` bases. */
function archiveSource(base: string): (id: string) => SkillFeedSource | undefined {
  const value = base.trim()
  if (value === '') return () => undefined
  if (value.startsWith('file:')) {
    let path: string
    try {
      path = value.startsWith('file://') ? fileURLToPath(value) : value.slice('file:'.length)
    } catch {
      return () => undefined
    }
    if (!path) return () => undefined
    const directory = join(
      dirname(path.endsWith('.json') ? path : join(path, 'skills-manifest.json')),
      'skills-data-zips',
    )
    return (id) => ({
      type: 'file',
      ref: `file:${join(directory, `${id}.zip`).replaceAll('\\', '/')}`,
    })
  }
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return () => undefined
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    return () => undefined
  const manifest = url.pathname.endsWith('.json')
    ? url
    : new URL('skills-manifest.json', url.pathname.endsWith('/') ? url.href : `${url.href}/`)
  return (id) => publishedSkillArchiveSource(id, manifest)
}

/**
 * Reads the published `skills-manifest.json` catalog on demand and caches the last successful read
 * for 10 minutes. Failures keep the last successful entries and report `status: 'failed'`.
 */
export function createSkillFeed(base?: string, fetcher?: typeof globalThis.fetch) {
  const baseUrl = remoteCatalogBase(base)
  const load = marketplaceSkillDocument(baseUrl, fetcher)
  const sourceFor = archiveSource(baseUrl)
  let entries: readonly SkillFeedEntry[] = []
  let failed = baseUrl !== '' && !load
  let loaded = false
  let nextReadAt = 0
  let pending: Promise<void> | undefined

  const refresh = (force = false): Promise<void> => {
    if (pending) return pending
    if (!load) return Promise.resolve()
    if (!force && Date.now() < nextReadAt) return Promise.resolve()
    pending = (async () => {
      try {
        const raw = await load(AbortSignal.timeout(READ_TIMEOUT_MS))
        entries = parseSkillFeed(raw, sourceFor, (message) => console.warn(message))
        loaded = true
        failed = false
        nextReadAt = Date.now() + REFRESH_MS
      } catch (error) {
        console.warn(
          '[skill-feed] Static skill catalog read failed:',
          error instanceof Error ? error.message : String(error),
        )
        failed = true
        nextReadAt = Date.now() + RETRY_MS
      } finally {
        pending = undefined
      }
    })()
    return pending
  }

  return Object.freeze({
    current: (): readonly SkillFeedEntry[] => entries,
    refresh,
    async readWithStatus(force = false): Promise<SkillFeedRead> {
      const updated = refresh(force)
      if (!loaded || failed || force) await updated
      return {
        entries,
        status: failed ? 'failed' : entries.length > 0 ? 'ok' : 'empty',
      }
    },
  })
}
