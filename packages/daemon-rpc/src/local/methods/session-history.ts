import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { AttachedFeed } from '@agnes/daemon-foundation/local/attached'
import type {
  AttachPrefs,
  CallContext,
  ConnectionState,
  LocalEndpoint,
} from '@agnes/daemon-foundation/local/endpoint'
import { SCAN_PAGE_MAX } from '@agnes/host'
import {
  rpcError,
  type SessionProjectUIHistoryParams,
  UI_HISTORY_DEFAULT_LIMIT,
  UI_HISTORY_MAX_LIMIT,
  UI_PROJECTION_DEFAULT_MAX_BYTES,
  UI_PROJECTION_MAX_BYTES,
  UI_PROJECTION_MIN_MAX_BYTES,
  type UINode,
  type UITurn,
} from '@agnes/protocol'
import type { SessionEntry } from '../sessions.js'
import type { AgnesContext } from './agnes.js'

const UI_HISTORY_CURSOR_SECRET = randomBytes(32)
// Keep reader admission within Core's private history-cut.ts row limit.
const HISTORY_READER_MAX_ROWS = 10_000
type UIHistoryCursorPayload = {
  sessionId: string
  generation: number
  surface: 'tui' | 'web' | 'channel' | null
  cut: number
  beforeIndex: number
  totalNodes: number
}

export function encodeUIHistoryCursor(payload: UIHistoryCursorPayload): string {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const signature = createHmac('sha256', UI_HISTORY_CURSOR_SECRET).update(`v1.${body}`).digest('base64url')
  return `v1.${body}.${signature}`
}

function decodeUIHistoryCursor(cursor: string): UIHistoryCursorPayload | null {
  if (cursor.length < 1 || cursor.length > 2048) return null
  const match = /^v1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(cursor)
  if (!match?.[1] || !match[2]) return null
  const expected = createHmac('sha256', UI_HISTORY_CURSOR_SECRET).update(`v1.${match[1]}`).digest()
  let given: Buffer
  try {
    given = Buffer.from(match[2], 'base64url')
    if (given.toString('base64url') !== match[2]) return null
  } catch {
    return null
  }
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null
  let value: unknown
  try {
    const decoded = Buffer.from(match[1], 'base64url')
    if (decoded.toString('base64url') !== match[1]) return null
    value = JSON.parse(decoded.toString('utf8'))
  } catch {
    return null
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  if (
    Object.keys(raw).sort().join(',') !== 'beforeIndex,cut,generation,sessionId,surface,totalNodes' ||
    typeof raw.sessionId !== 'string' ||
    raw.sessionId.length < 1 ||
    raw.sessionId.length > 512 ||
    !Number.isSafeInteger(raw.generation) ||
    (raw.generation as number) < 1 ||
    !Number.isSafeInteger(raw.cut) ||
    (raw.cut as number) < 0 ||
    !Number.isSafeInteger(raw.beforeIndex) ||
    (raw.beforeIndex as number) < 0 ||
    !Number.isSafeInteger(raw.totalNodes) ||
    (raw.totalNodes as number) < (raw.beforeIndex as number) ||
    ![null, 'tui', 'web', 'channel'].includes(raw.surface as null | string)
  )
    return null
  return raw as UIHistoryCursorPayload
}

export const boundedProjectionInteger = (
  value: number | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
  name: string,
): number => {
  const resolved = value ?? fallback
  if (!Number.isSafeInteger(resolved) || resolved < minimum)
    throw rpcError('INVALID_PARAMS', { reason: `invalid ${name}` })
  return Math.min(resolved, maximum)
}

type HistoryReadAccess = { reader: string; signal: AbortSignal; binding: symbol }
type HistorySession = Omit<SessionEntry['session'], 'projectUIHistory'> & {
  readonly historyCutReaderBinding?: symbol
  projectUIHistory(
    cut: number,
    beforeIndex: number,
    options: { surface?: string; limit?: number; maxBytes?: number },
    access?: HistoryReadAccess,
  ): Promise<unknown>
}

type Reader = { stamp: symbol; id: string }
type HistoryAttachment = {
  conn: ConnectionState
  principalId: string
  prefs: AttachPrefs
  entry: SessionEntry
  generation: number
  binding: symbol
  closed: AbortController
  ownership: AbortController
  reader?: Reader
}

const historyMethod = 'session.projectUIHistory'

function sameEntry(expected: SessionEntry, current: SessionEntry | undefined, generation: number): boolean {
  return (
    current !== undefined &&
    (expected.sameEntry?.(current) ?? expected === current) &&
    expected.session === current.session &&
    expected.ac === current.ac &&
    current.generation === generation &&
    !expected.ac.signal.aborted
  )
}

function isLocal(conn: ConnectionState): boolean {
  return (
    conn.initialized &&
    conn.authKind === 'local' &&
    conn.credentialKind === 'local' &&
    conn.credential?.kind === 'local' &&
    (conn.localListener === 'unix' || conn.localListener === 'web')
  )
}

export function registerSessionHistory(
  ep: LocalEndpoint,
  cx: Pick<AgnesContext, 'registry' | 'readOwnerStamp'>,
  attached: Map<string, AttachedFeed>,
  requireOwner: (method: string, sessionId: string, call: CallContext) => void,
) {
  const completed = new WeakMap<AttachedFeed, HistoryAttachment>()
  const liveLocalCall = (call: CallContext) =>
    call.conn === ep.conn && !call.signal.aborted && isLocal(call.conn)
  const readStamp = () => {
    try {
      const stamp = cx.readOwnerStamp?.()
      if (typeof stamp === 'symbol') return stamp
    } catch {
      // A failed sample leaves only the ordinary Owner-authorized read available.
    }
  }
  const authorize = (sessionId: string, call: CallContext, attachment?: HistoryAttachment) => {
    try {
      requireOwner(historyMethod, sessionId, call)
    } catch (error) {
      if (attachment) {
        const revoked = attachment.ownership
        attachment.ownership = new AbortController()
        delete attachment.reader
        revoked.abort()
      }
      throw error
    }
  }
  const sampleAuthorizedOwner = (
    sessionId: string,
    call: CallContext,
    attachment: HistoryAttachment,
    reader: Reader | undefined,
  ) => {
    let stamp: symbol | undefined
    try {
      const before = readStamp()
      authorize(sessionId, call, attachment)
      if (before !== undefined && before === readStamp()) stamp = before
      return stamp
    } finally {
      // An unrelated write may rotate the reader without affecting the current Owner's page.
      // An older in-flight response must never evict a newer reader.
      if (reader && attachment.reader === reader && reader.stamp !== stamp) delete attachment.reader
    }
  }

  const currentAttachment = (
    grant: HistoryAttachment,
    feed: AttachedFeed | undefined,
    entry: SessionEntry,
    sessionId: string,
    call: CallContext,
  ) =>
    liveLocalCall(call) &&
    call.conn === grant.conn &&
    call.conn.principalId === grant.principalId &&
    call.conn.attached.get(sessionId) === grant.prefs &&
    attached.get(sessionId) === feed &&
    !grant.closed.signal.aborted &&
    sameEntry(grant.entry, entry, grant.generation) &&
    (entry.session as HistorySession).historyCutReaderBinding === grant.binding

  ep.register('_agnes/v1/session.projectUIHistory', async (params, c) => {
    const p = params as SessionProjectUIHistoryParams
    const feed = attached.get(p.sessionId)
    const grant = liveLocalCall(c) && feed ? completed.get(feed) : undefined
    // Keep Owner errors ahead of cursor and projection errors for every request.
    authorize(p.sessionId, c, grant)
    const decoded = decodeUIHistoryCursor(p.cursor)
    if (!decoded || decoded.sessionId !== p.sessionId)
      throw rpcError('INVALID_PARAMS', { reason: 'invalid UI history cursor' })
    const entry = cx.registry.require(p.sessionId)
    if (decoded.generation !== entry.generation)
      throw rpcError('GENERATION_STALE', { generation: entry.generation })
    const lastSeq = entry.session.lastSeq
    if (decoded.cut > lastSeq) throw rpcError('CURSOR_OUT_OF_RANGE', { earliestSeq: 0, lastSeq })
    const denied = () => rpcError('CAPABILITY_DENIED', { method: historyMethod, sessionId: p.sessionId })
    if (c.signal.aborted || entry.ac.signal.aborted) throw denied()
    const limit = boundedProjectionInteger(
      p.limit,
      UI_HISTORY_DEFAULT_LIMIT,
      1,
      UI_HISTORY_MAX_LIMIT,
      'history node limit',
    )
    const maxBytes = boundedProjectionInteger(
      p.maxBytes,
      UI_PROJECTION_DEFAULT_MAX_BYTES,
      UI_PROJECTION_MIN_MAX_BYTES,
      UI_PROJECTION_MAX_BYTES,
      'projection byte limit',
    )
    let core: {
      sessionId: string
      cut: number
      nodes: UINode[]
      turns: UITurn[]
      hasEarlier: boolean
      startIndex: number
      totalNodes: number
    }
    const options = {
      ...(decoded.surface ? { surface: decoded.surface } : {}),
      limit,
      maxBytes: Math.max(1, maxBytes - 4096),
    }
    const bound = grant && currentAttachment(grant, feed, entry, p.sessionId, c) ? grant : undefined
    const ownership = bound?.ownership.signal
    let reader: Reader | undefined
    let access: HistoryReadAccess | undefined
    if (
      bound &&
      ownership &&
      decoded.cut > SCAN_PAGE_MAX &&
      decoded.cut <= HISTORY_READER_MAX_ROWS &&
      decoded.cut < lastSeq
    ) {
      const stamp = sampleAuthorizedOwner(p.sessionId, c, bound, bound.reader)
      if (stamp !== undefined) {
        reader = bound.reader ??= { stamp, id: randomUUID() }
        access = {
          reader: reader.id,
          signal: AbortSignal.any([c.signal, entry.ac.signal, bound.closed.signal, ownership]),
          binding: bound.binding,
        }
      }
    }
    const verify = () => {
      if (bound && reader) sampleAuthorizedOwner(p.sessionId, c, bound, reader)
      else authorize(p.sessionId, c, bound)
      const current = cx.registry.get(p.sessionId)
      if (current && current.generation !== decoded.generation)
        throw rpcError('GENERATION_STALE', { generation: current.generation })
      if (
        c.signal.aborted ||
        ownership?.aborted ||
        !sameEntry(entry, current, decoded.generation) ||
        (bound && (!current || !currentAttachment(bound, feed, current, p.sessionId, c)))
      )
        throw denied()
    }
    try {
      core = (await (access
        ? (entry.session as HistorySession).projectUIHistory(
            decoded.cut,
            decoded.beforeIndex,
            options,
            access,
          )
        : entry.session.projectUIHistory(decoded.cut, decoded.beforeIndex, options))) as typeof core
    } catch (error) {
      verify()
      if ((error as { code?: unknown })?.code === 'E_ENVELOPE')
        throw rpcError('CURSOR_OUT_OF_RANGE', { earliestSeq: 0, lastSeq: entry.session.lastSeq })
      throw error
    }
    verify()
    if (
      core.sessionId !== p.sessionId ||
      core.cut !== decoded.cut ||
      core.totalNodes !== decoded.totalNodes ||
      core.startIndex + core.nodes.length !== decoded.beforeIndex
    )
      throw rpcError('CURSOR_OUT_OF_RANGE', { earliestSeq: 0, lastSeq: entry.session.lastSeq })

    let nodes = core.nodes
    let startIndex = core.startIndex
    for (;;) {
      const nodeIds = new Set(nodes.map((node) => node.id))
      const turns = core.turns.filter((turn) => turn.nodeIds.some((id) => nodeIds.has(id)))
      const hasEarlier = startIndex > 0
      const result = {
        sessionId: p.sessionId,
        generation: decoded.generation,
        cut: decoded.cut,
        nodes,
        turns,
        hasEarlier,
        ...(hasEarlier
          ? {
              cursor: encodeUIHistoryCursor({
                ...decoded,
                beforeIndex: startIndex,
              }),
            }
          : {}),
        startIndex,
        totalNodes: core.totalNodes,
      }
      if (Buffer.byteLength(JSON.stringify(result), 'utf8') <= maxBytes) {
        c.beforeRespond?.(verify)
        return result
      }
      if (nodes.length <= 1) throw rpcError('INTERNAL_ERROR', { code: 'UI_PROJECTION_NODE_TOO_LARGE' })
      nodes = nodes.slice(1)
      startIndex += 1
    }
  })

  return {
    completeAttach(
      call: CallContext,
      sessionId: string,
      entry: SessionEntry,
      generation: number,
      feed: AttachedFeed,
      prefs: AttachPrefs,
    ) {
      if (!cx.readOwnerStamp || !liveLocalCall(call)) return
      const binding = (entry.session as HistorySession).historyCutReaderBinding
      if (
        typeof binding !== 'symbol' ||
        attached.get(sessionId) !== feed ||
        call.conn.attached.get(sessionId) !== prefs ||
        !sameEntry(entry, cx.registry.get(sessionId), generation)
      )
        return
      requireOwner('session.attach', sessionId, call)
      completed.set(feed, {
        conn: call.conn,
        principalId: call.conn.principalId,
        prefs,
        entry,
        generation,
        binding,
        closed: new AbortController(),
        ownership: new AbortController(),
      })
    },
    invalidate(feed: AttachedFeed | undefined) {
      if (!feed) return
      completed.get(feed)?.closed.abort()
      completed.delete(feed)
    },
  }
}
