import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { replaceFileAtomicSync } from '@agnes/system-node'
import { deploymentFetch } from '@agnes/system-node/deployment-network'
import {
  CHANNEL_SUITE_COLLECTION_ID,
  type CommunitySnapshot,
  isCommunitySnapshot,
  itemProvides,
  projectCatalogCollections,
} from './community-catalog.js'
import { COMMUNITY_INDEX_URL, indexedCommunityCatalog } from './community-index.js'

export type { CommunitySnapshot } from './community-catalog.js'

export type CommunityDiscoveryHandle = {
  read(): CommunitySnapshot
  refresh(): Promise<CommunitySnapshot>
  start(): void
  close(): Promise<void>
}

const PERIOD = 6 * 60 * 60 * 1000
const MANUAL_REFRESH_COOLDOWN_MS = 10_000
const MAX_BYTES = 2 * 1024 * 1024
const MAX_CACHE_BYTES = 8 * 1024 * 1024
const LEGACY_TOPICS = ['agh-plugin', 'dsh-plugin'] as const
type Failure = NonNullable<CommunitySnapshot['error']>

class SyncFailure extends Error {
  constructor(
    readonly code: Failure,
    readonly retryAt = 0,
  ) {
    super(code)
  }
}

async function boundedFile(path: string, maxBytes = MAX_BYTES): Promise<unknown> {
  const stat = await lstat(path)
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maxBytes) throw new Error('invalid cache')
  const data = await readFile(path)
  if (data.byteLength > maxBytes) throw new Error('invalid cache')
  return JSON.parse(data.toString('utf8'))
}

async function boundedJson(response: Response): Promise<unknown> {
  if (!response.body) throw new SyncFailure('invalid-data')
  const reader = response.body.getReader()
  const parts: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const part = await reader.read()
      if (part.done) break
      size += part.value.byteLength
      if (size > MAX_BYTES) throw new SyncFailure('invalid-data')
      parts.push(part.value)
    }
    try {
      return JSON.parse(Buffer.concat(parts).toString('utf8'))
    } catch {
      throw new SyncFailure('invalid-data')
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined)
    throw error
  } finally {
    reader.releaseLock()
  }
}

function overlayCatalog(
  snapshot: CommunitySnapshot,
  overrides: ReturnType<typeof indexedCommunityCatalog>,
): CommunitySnapshot {
  const { collections: declared, featured, showcases, ...official } = snapshot
  // A local override must not inherit an official recommendation for the same package ID.
  const replaced = new Set(overrides.items.map((item) => item.id))
  const examples = showcases?.filter(({ id }) => !replaced.has(id))
  const retained = featured?.filter((id) => !replaced.has(id))
  const byId = new Map(official.items.map((item) => [item.id, item]))
  for (const item of overrides.items) byId.set(item.id, item)
  const items = [...byId.values()]
  const collections = projectCatalogCollections(
    items.map((item) => ({ id: item.id, provides: itemProvides(item) })),
    declared?.filter(({ id, curated }) => id !== CHANNEL_SUITE_COLLECTION_ID || curated !== false),
  )
  const merged = {
    ...official,
    ...(examples?.length ? { showcases: examples } : {}),
    ...(retained?.length ? { featured: retained } : {}),
    items,
    totalReported: items.length,
    ...(collections ? { collections } : {}),
  }
  if (isCommunitySnapshot(merged, 6)) return merged
  // An oversized combined catalog must still have a readable local catalog, without rewriting the official cache.
  return {
    ...official,
    state: 'failed',
    error: 'storage',
    items: overrides.items,
    totalReported: overrides.items.length,
    ...(overrides.collections ? { collections: overrides.collections } : {}),
  }
}

/** One daemon/profile-owned synchronizer. read() never fetches, schedules, or writes. */
export async function openCommunityDiscovery(options: {
  directory: string
  fetch?: typeof fetch
  now?: () => number
  random?: () => number
}): Promise<CommunityDiscoveryHandle> {
  const now = options.now ?? Date.now
  const random = options.random ?? Math.random
  const fetcher = options.fetch ?? deploymentFetch
  let enabled = true
  let configError = false
  let overrides: ReturnType<typeof indexedCommunityCatalog> = { items: [] }
  try {
    const raw = (await boundedFile(join(options.directory, 'community-discovery.json'))) as Record<
      string,
      unknown
    >
    if (
      !raw ||
      typeof raw !== 'object' ||
      Array.isArray(raw) ||
      Object.keys(raw).some((key) => !['enabled', 'topics', 'overrides'].includes(key)) ||
      (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') ||
      (raw.topics !== undefined &&
        (!Array.isArray(raw.topics) ||
          !raw.topics.length ||
          raw.topics.length > 2 ||
          raw.topics.some((topic) => !LEGACY_TOPICS.includes(topic as (typeof LEGACY_TOPICS)[number]))))
    )
      throw new Error('configuration')
    if (raw.overrides !== undefined)
      overrides = indexedCommunityCatalog({ format: 1, plugins: raw.overrides })
    enabled = raw.enabled !== false
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      enabled = false
      configError = true
    }
  }
  const fingerprint = `index-v6|${COMMUNITY_INDEX_URL}`
  const path = join(options.directory, 'community-discovery-cache.json')
  let needsShowcases = false
  let snapshot: CommunitySnapshot = {
    state: enabled ? 'pending' : 'disabled',
    lastSuccessAt: null,
    nextAttemptAt: null,
    error: configError ? 'configuration' : null,
    totalReported: 0,
    items: [],
  }
  if (enabled) {
    try {
      const raw = (await boundedFile(path, MAX_CACHE_BYTES)) as {
        version?: number
        fingerprint?: string
        snapshot?: unknown
      }
      if (
        ((raw.version === 4 && raw.fingerprint === `index-v4|${COMMUNITY_INDEX_URL}`) ||
          (raw.version === 5 && raw.fingerprint === `index-v5|${COMMUNITY_INDEX_URL}`) ||
          (raw.version === 6 && raw.fingerprint === fingerprint)) &&
        isCommunitySnapshot(raw.snapshot, raw.version) &&
        (!raw.snapshot.lastSuccessAt || Date.parse(raw.snapshot.lastSuccessAt) <= now()) &&
        (!raw.snapshot.nextAttemptAt || Number.isFinite(Date.parse(raw.snapshot.nextAttemptAt)))
      ) {
        // Old caches remain readable while a single background refresh adds showcases.
        // Never bypass a failure's retry deadline.
        needsShowcases = raw.version < 6 && raw.snapshot.state === 'ready'
        snapshot = {
          ...raw.snapshot,
          state: raw.snapshot.state === 'syncing' ? 'pending' : raw.snapshot.state,
        }
      }
    } catch {
      /* Missing or damaged discovery is not a startup failure. */
    }
  }
  let presentation: { official: CommunitySnapshot; combined: CommunitySnapshot } | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let active: Promise<void> | undefined
  let stopped = false
  let started = false
  let failures = 0
  let rateLimitUntil = 0
  if (snapshot.state === 'failed' && snapshot.error === 'rate-limit' && snapshot.nextAttemptAt) {
    const parsed = Date.parse(snapshot.nextAttemptAt)
    if (Number.isFinite(parsed)) rateLimitUntil = parsed
  }
  const controller = new AbortController()
  const persist = async (value: CommunitySnapshot) => {
    const data = JSON.stringify({ version: 6, fingerprint, snapshot: value })
    if (Buffer.byteLength(data) > MAX_CACHE_BYTES) throw new SyncFailure('storage')
    // The profile directory is already private; cache loss on power failure is recoverable.
    replaceFileAtomicSync(path, data)
  }
  function schedule(delay: number) {
    if (stopped || !enabled) return
    timer = setTimeout(
      () => {
        const remaining = Date.parse(snapshot.nextAttemptAt ?? '') - now()
        if (remaining > 0) schedule(remaining)
        else void sync()
      },
      Math.min(2_147_000_000, Math.max(1000, delay)),
    )
    timer.unref()
  }
  async function request(
    url: URL | string,
    requestOptions?: { bypassHttpCache?: boolean },
  ): Promise<unknown> {
    const response = await fetcher(url, {
      redirect: 'error',
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]),
      headers: {
        Accept: 'application/json',
        'User-Agent': 'Agnes-Harness-Community',
        ...(requestOptions?.bypassHttpCache ? { 'Cache-Control': 'no-cache' } : {}),
      },
    })
    if (!response.ok) {
      await response.body?.cancel()
      if (response.status === 403 || response.status === 429) {
        const retryHeader = response.headers.get('retry-after')
        const retry = Number(retryHeader)
        const reset = Number(response.headers.get('x-ratelimit-reset')) * 1000
        const retryAt =
          Number.isFinite(retry) && retry > 0 ? now() + retry * 1000 : Date.parse(retryHeader ?? '')
        const validTime = (value: number) =>
          Number.isFinite(value) && value >= 0 && value < 8.64e15 ? value : 0
        throw new SyncFailure('rate-limit', Math.max(now() + 60_000, validTime(retryAt), validTime(reset)))
      }
      throw new SyncFailure('network')
    }
    return boundedJson(response)
  }
  async function collect(collectOptions?: { bypassHttpCache?: boolean }) {
    const index = await request(COMMUNITY_INDEX_URL, collectOptions)
    try {
      const catalog = indexedCommunityCatalog(index)
      return { ...catalog, totalReported: catalog.items.length }
    } catch {
      throw new SyncFailure('invalid-data')
    }
  }

  function sync(syncOptions?: { bypassHttpCache?: boolean }): Promise<void> {
    if (active) return active
    if (stopped || !enabled) return Promise.resolve()
    clearTimeout(timer)
    needsShowcases = false
    snapshot = { ...snapshot, state: 'syncing' }
    active = (async () => {
      try {
        const data = await collect(syncOptions)
        if (stopped) return
        const next: CommunitySnapshot = {
          ...data,
          state: 'ready',
          error: null,
          lastSuccessAt: new Date(now()).toISOString(),
          nextAttemptAt: new Date(now() + PERIOD + random() * 300_000).toISOString(),
        }
        try {
          await persist(next)
        } catch {
          throw new SyncFailure('storage')
        }
        snapshot = next
        failures = 0
        rateLimitUntil = 0
      } catch (error) {
        if (stopped) return
        const delays = [60_000, 300_000, 900_000, 3_600_000]
        const delay = delays[Math.min(failures++, delays.length - 1)] ?? 3_600_000
        const failure = error instanceof SyncFailure ? error : new SyncFailure('network')
        const nextAttempt = Math.max(now() + delay, failure.retryAt)
        rateLimitUntil = failure.code === 'rate-limit' ? nextAttempt : 0
        snapshot = {
          ...snapshot,
          state: 'failed',
          error: failure.code,
          nextAttemptAt: new Date(nextAttempt).toISOString(),
        }
        await persist(snapshot).catch(() => undefined)
      } finally {
        active = undefined
        if (!stopped) schedule(Math.max(1000, Date.parse(snapshot.nextAttemptAt ?? '') - now() || PERIOD))
      }
    })()
    return active
  }
  function read(): CommunitySnapshot {
    if (!enabled || !overrides.items.length) return structuredClone(snapshot)
    if (presentation?.official !== snapshot)
      presentation = { official: snapshot, combined: overlayCatalog(snapshot, overrides) }
    return structuredClone(presentation.combined)
  }
  return {
    read,
    async refresh(): Promise<CommunitySnapshot> {
      if (stopped || !enabled) return read()
      if (active) {
        await active
        return read()
      }
      if (snapshot.state === 'failed' && snapshot.error === 'rate-limit' && rateLimitUntil > now())
        return read()
      if (snapshot.state === 'ready' && snapshot.lastSuccessAt !== null) {
        const elapsed = now() - Date.parse(snapshot.lastSuccessAt)
        if (elapsed >= 0 && elapsed < MANUAL_REFRESH_COOLDOWN_MS) return read()
      }
      await sync({ bypassHttpCache: true })
      return read()
    },
    start() {
      if (started || stopped || !enabled) return
      started = true
      const due = needsShowcases
        ? 1000
        : snapshot.nextAttemptAt
          ? Date.parse(snapshot.nextAttemptAt) - now()
          : 10_000 + random() * 20_000
      snapshot = { ...snapshot, nextAttemptAt: new Date(now() + Math.max(1000, due)).toISOString() }
      schedule(due)
    },
    async close() {
      stopped = true
      clearTimeout(timer)
      controller.abort()
      await active
    },
  }
}
