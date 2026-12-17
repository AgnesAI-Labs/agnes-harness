import type { ChannelAdapter, ChannelCapabilities } from '@agnes/extension-api/channel-contract'
import { rpcError } from '@agnes/protocol'

export const CHANNEL_READ_CAPABILITY = {
  fetchMessages: 'messages',
  listThread: 'threads',
  listHistory: 'history',
  listChats: 'chats',
  listMembers: 'members',
} as const

export type ChannelReadMethod = keyof typeof CHANNEL_READ_CAPABILITY

export const CHANNEL_PAGE_SIZE = 50
export const CHANNEL_MAX_PAGES = 200

export const channelUnavailableError = () => rpcError('SEMANTIC_REJECTED', { code: 'CHANNEL_UNAVAILABLE' })
export const channelInvalidParamsError = () => rpcError('INVALID_PARAMS')
export const channelCapabilityDeniedError = () => rpcError('CAPABILITY_DENIED')
export const channelReadInvalidError = () => rpcError('SEMANTIC_REJECTED', { code: 'CHANNEL_READ_INVALID' })
export const channelCursorStalledError = () =>
  rpcError('SEMANTIC_REJECTED', { code: 'CHANNEL_CURSOR_STALLED' })
export const channelReadTooLargeError = () =>
  rpcError('SEMANTIC_REJECTED', { code: 'CHANNEL_READ_TOO_LARGE' })

export const isNonEmptyText = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0

export const cursorOption = (cursor: string | undefined) => (cursor ? { cursor } : {})

export function hasChannelReadCapability(
  capabilities: ChannelCapabilities | undefined,
  reads: Partial<Pick<ChannelAdapter, ChannelReadMethod>>,
  name: ChannelReadMethod,
): boolean {
  return capabilities?.read?.[CHANNEL_READ_CAPABILITY[name]] === true && typeof reads[name] === 'function'
}

export function resolveChannelReader<K extends ChannelReadMethod>(
  capabilities: ChannelCapabilities | undefined,
  reads: Partial<Pick<ChannelAdapter, ChannelReadMethod>>,
  name: K,
): NonNullable<ChannelAdapter[K]> {
  const read = reads[name]
  if (capabilities?.read?.[CHANNEL_READ_CAPABILITY[name]] !== true || typeof read !== 'function') {
    throw channelCapabilityDeniedError()
  }
  return read as NonNullable<ChannelAdapter[K]>
}

/**
 * Joins cursor pages up to `limit` items and `maxPages` adapter calls. Refuses malformed pages,
 * cursors that repeat or fail to advance, and reads exceeding `maxPages`.
 */
export async function collectChannelPages<T>(
  next: (cursor: string | undefined, remaining: number) => Promise<{ items: unknown; cursor?: string }>,
  options: {
    limit?: number
    maxPages?: number
    admit?: () => void
  } = {},
): Promise<T[]> {
  const limit = options.limit ?? Number.POSITIVE_INFINITY
  const maxPages = options.maxPages ?? CHANNEL_MAX_PAGES
  const items: T[] = []
  let cursor: string | undefined
  for (let page = 0; page < maxPages; page++) {
    const result = await next(cursor, limit - items.length)
    options.admit?.()
    if (!Array.isArray(result?.items)) throw channelReadInvalidError()
    const pageItems = result.items as T[]
    const take = Math.min(pageItems.length, limit - items.length)
    for (let i = 0; i < take; i++) items.push(pageItems[i]!)
    if (items.length >= limit) return items
    if (!result.cursor) return items
    if (result.cursor === cursor) throw channelCursorStalledError()
    cursor = result.cursor
  }
  throw channelReadTooLargeError()
}

export type BoundedChannelPage<T> = {
  items: T[]
  nextCursor?: string
  hasMore: boolean
  truncated?: true
}

/**
 * Collects one bounded window for agentic reads starting at an optional caller cursor. Enforces
 * cursor advancement (detecting repeated or stalled cursors), bounded item and page caps, and
 * re-checks `admit()` before and after every page fetch.
 * Message windows deduplicate within the call and return cursors only at whole-page boundaries.
 */
export async function readBoundedChannelPages<T>(
  next: (cursor: string | undefined, remaining: number) => Promise<{ items: unknown; cursor?: string }>,
  options: {
    initialCursor?: string
    maxItems: number
    maxPages: number
    admit?: () => void
    messageKey?: (item: T) => string
  },
): Promise<BoundedChannelPage<T>> {
  const items: T[] = []
  const seenMessages = new Set<string>()
  let cursor = options.initialCursor
  const seenCursors = new Set<string>(cursor ? [cursor] : [])
  for (let page = 0; page < options.maxPages; page++) {
    options.admit?.()
    const remaining = Math.max(1, options.maxItems - items.length)
    const result = await next(cursor, remaining)
    options.admit?.()
    if (!Array.isArray(result?.items)) throw channelReadInvalidError()
    const nextCursor = result.cursor
    if (nextCursor !== undefined && typeof nextCursor !== 'string') throw channelReadInvalidError()
    if (nextCursor && seenCursors.has(nextCursor)) throw channelCursorStalledError()
    const pageStart = items.length
    let truncated = false
    for (const item of result.items as T[]) {
      const key = options.messageKey?.(item)
      if (key !== undefined && seenMessages.has(key)) continue
      if (items.length >= options.maxItems) {
        truncated = true
        break
      }
      if (key !== undefined) seenMessages.add(key)
      items.push(item)
    }
    if (truncated && options.messageKey) {
      if (pageStart === 0) return { items, hasMore: true, truncated: true }
      // Leave the whole page for the next call because the adapter's next cursor skips its tail.
      items.length = pageStart
      return { items, ...(cursor ? { nextCursor: cursor } : {}), hasMore: true }
    }
    if (truncated || items.length >= options.maxItems) {
      return {
        items,
        ...(nextCursor ? { nextCursor } : {}),
        hasMore: Boolean(nextCursor) || truncated,
        ...(truncated ? { truncated: true as const } : {}),
      }
    }
    if (!nextCursor) {
      return { items, hasMore: false }
    }
    seenCursors.add(nextCursor)
    cursor = nextCursor
  }
  if (items.length === 0) throw channelReadTooLargeError()
  return {
    items,
    ...(cursor ? { nextCursor: cursor } : {}),
    hasMore: true,
  }
}

export function extractChannelErrorCode(error: unknown, fallback = 'CHANNEL_UNAVAILABLE'): string {
  if (error && typeof error === 'object') {
    const data = (error as { data?: { code?: unknown } }).data
    if (typeof data?.code === 'string' && data.code.length > 0) return data.code
    const message = (error as { message?: unknown }).message
    if (message === 'INVALID_PARAMS' || message === 'CAPABILITY_DENIED') return message
  }
  return fallback
}
