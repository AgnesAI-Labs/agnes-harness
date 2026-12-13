import type { RefReply } from '@agnes/extension-api'
import { type Context, defineAgnesPlugin, defineTool } from '@agnes/plugin-runtime'
import { Type } from '@sinclair/typebox'
import {
  bindSessionQuery,
  closeSessionQuery,
  type QueryMount,
  type ResolveHistoryView,
  runSessionEventRead,
  runSessionEventSearch,
  runSessionEventTrace,
  runSessionRecall,
  runSessionSearch,
  runSessionTrace,
} from './runtime.js'

const READ_ONLY = {
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: false,
  replay: 'safe' as const,
  deferLoading: true,
  discoveryGroup: 'Session history (search compacted messages and other sessions, read citations and events)',
  requiresApproval: 'never' as const,
}

const query = Type.String({ minLength: 1, maxLength: 256 })
const sessionId = Type.String({ minLength: 1, maxLength: 256 })
const seq = Type.Integer({ minimum: 1 })
const window = Type.Optional(Type.Integer({ minimum: 0, maximum: 20 }))

function historyTools(mount?: QueryMount) {
  const sessionSearchTool = defineTool({
    name: 'session_search',
    description:
      'Search by one short literal phrase in other authorized workspace sessions and compacted originals on this lane. Excludes visible messages here. Check those first. Returns one match per session. After a miss, retry only with a new lead.',
    parameters: Type.Object({ query }, { additionalProperties: false }),
    meta: READ_ONLY,
    async execute(args, ctx) {
      return runSessionSearch(args.query, ctx, mount)
    },
  })

  const sessionRecallTool = defineTool({
    name: 'session_recall',
    description:
      'Find events by English or Chinese keywords in other authorized workspace sessions and compacted originals on this lane. Excludes visible messages here. Open a hit only for missing context or verification.',
    parameters: Type.Object(
      { query, limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })) },
      { additionalProperties: false },
    ),
    meta: { ...READ_ONLY, isOpenWorld: true },
    async execute(args, ctx) {
      return runSessionRecall(args.query, args.limit, ctx, mount)
    },
  })

  const sessionEventSearchTool = defineTool({
    name: 'session_event_search',
    description:
      'Find a literal name, ID or phrase in an authorized session. Add seq to search inside a specific event, including beyond a long message preview. Use the matching excerpt if sufficient. Omit seq to compare updates.',
    parameters: Type.Object({ sessionId, query, seq: Type.Optional(seq) }, { additionalProperties: false }),
    meta: READ_ONLY,
    async execute(args, ctx) {
      return runSessionEventSearch(args.sessionId, args.query, ctx, mount, args.seq)
    },
  })

  const sessionTraceTool = defineTool({
    name: 'session_trace',
    description:
      'Show the authorized ancestor and descendant sessions of one session. Read-only. Sessions outside this workspace are marked unavailable.',
    parameters: Type.Object({ sessionId }, { additionalProperties: false }),
    meta: READ_ONLY,
    async execute(args, ctx) {
      return runSessionTrace(args.sessionId, ctx, mount)
    },
  })

  const sessionEventTraceTool = defineTool({
    name: 'session_event_trace',
    description:
      'Show the source events and later events that cite one event in an authorized session. Read-only.',
    parameters: Type.Object({ sessionId, seq }, { additionalProperties: false }),
    meta: READ_ONLY,
    async execute(args, ctx) {
      return runSessionEventTrace(args.sessionId, args.seq, ctx, mount)
    },
  })

  const sessionEventReadTool = defineTool({
    name: 'session_event_read',
    description:
      'Read an event by sessionId and seq. For surrounding dialogue use neighbors="messages" (two per side by default). Otherwise before/after count raw events, including internal steps. Up to 20 per side. For text beyond a limited prefix use session_event_search with query and seq. Check current values separately.',
    parameters: Type.Object(
      {
        sessionId,
        seq,
        before: window,
        after: window,
        neighbors: Type.Optional(Type.Union([Type.Literal('events'), Type.Literal('messages')])),
      },
      { additionalProperties: false },
    ),
    meta: READ_ONLY,
    async execute(args, ctx) {
      return runSessionEventRead(
        args.sessionId,
        args.seq,
        args.before,
        args.after,
        ctx,
        mount,
        args.neighbors,
      )
    },
  })

  return {
    sessionSearchTool,
    sessionRecallTool,
    sessionEventSearchTool,
    sessionTraceTool,
    sessionEventTraceTool,
    sessionEventReadTool,
  }
}
export const {
  sessionSearchTool,
  sessionRecallTool,
  sessionEventSearchTool,
  sessionTraceTool,
  sessionEventTraceTool,
  sessionEventReadTool,
} = historyTools()

const shortRef = /^r1\.[1-9a-z][0-9a-z]{0,5}\.(?:[1-9]|[1-9][0-9]|1[0-9]{2}|2[0-4][0-9]|25[0-6])$/u

function publicReply(
  reply: RefReply,
  ref?: string,
  mode?: 'snapshot' | 'current',
  expectedVersion?: string,
): RefReply {
  if (!reply.ok) {
    const allowed = [
      'INVALID_REF',
      'DENIED',
      'NOT_FOUND',
      'VERSION_MISMATCH',
      'EXPIRED',
      'UNVERIFIED',
      'UNAVAILABLE',
    ]
    return { ok: false, code: allowed.includes(reply.code) ? reply.code : 'UNAVAILABLE' }
  }
  const {
    requested,
    resolvedRef,
    version,
    freshness,
    expiresAt,
    spanSha,
    spanBytes,
    pageBounds,
    text,
    lastPage,
    cursor,
  } = reply
  if (
    ![requested, resolvedRef, version, spanSha, text].every((v) => typeof v === 'string') ||
    !['historical', 'unknown', 'current'].includes(freshness) ||
    typeof lastPage !== 'boolean' ||
    (expiresAt !== null && typeof expiresAt !== 'string') ||
    (cursor !== null && typeof cursor !== 'string') ||
    !Number.isSafeInteger(spanBytes) ||
    !Array.isArray(pageBounds) ||
    !pageBounds.every(Number.isSafeInteger) ||
    pageBounds.length !== 2
  )
    return { ok: false, code: 'UNAVAILABLE' }
  // Host binds and verifies the source and each cursor. A saved version can only
  // narrow that read, never select a different view or authorize a fallback.
  if (
    !version ||
    !spanSha ||
    freshness === 'unknown' ||
    (mode === 'current' && freshness !== 'current') ||
    (mode === 'snapshot' && freshness !== 'historical')
  )
    return { ok: false, code: 'UNVERIFIED' }
  if (
    !shortRef.test(requested) ||
    requested !== resolvedRef ||
    (ref !== undefined && requested !== ref) ||
    (expectedVersion !== undefined && version !== expectedVersion)
  )
    return { ok: false, code: 'VERSION_MISMATCH' }
  return {
    ok: true,
    requested,
    resolvedRef,
    version,
    freshness,
    expiresAt,
    spanSha,
    spanBytes,
    pageBounds: [pageBounds[0], pageBounds[1]],
    text,
    lastPage,
    cursor,
  }
}

export const sessionRefReadTool = defineTool({
  name: 'session_ref_read',
  description:
    'Read a citation issued in this branch. Copy the r1. label without the brackets into ref and supply mode. Use snapshot for recorded evidence. Envelope IDs and event numbers are not citations. Never scan by number or substitute a local number for a foreign citation. A read covers up to two pages, each at most 8192 bytes. For page two send only cursor. Report remaining gaps.',
  parameters: Type.Object(
    {
      ref: Type.Optional(Type.String()),
      mode: Type.Optional(Type.Union([Type.Literal('snapshot'), Type.Literal('current')])),
      expectedVersion: Type.Optional(
        Type.String({
          minLength: 1,
          maxLength: 256,
          description: 'When reopening a passage, copy its previously returned version on the first call.',
        }),
      ),
      cursor: Type.Optional(Type.String()),
      pageBytes: Type.Optional(Type.Integer({ minimum: 1, maximum: 8192 })),
    },
    { additionalProperties: false },
  ),
  meta: READ_ONLY,
  async execute(args, ctx) {
    const { ref, mode, cursor, pageBytes, expectedVersion } = args
    const first =
      cursor === undefined &&
      typeof ref === 'string' &&
      shortRef.test(ref) &&
      (expectedVersion === undefined ||
        (typeof expectedVersion === 'string' &&
          expectedVersion.length > 0 &&
          expectedVersion.length <= 256)) &&
      (mode === 'snapshot' || mode === 'current')
    const next =
      ref === undefined &&
      mode === undefined &&
      expectedVersion === undefined &&
      typeof cursor === 'string' &&
      !!cursor
    const validSize =
      pageBytes === undefined || (Number.isSafeInteger(pageBytes) && pageBytes >= 1 && pageBytes <= 8192)
    let reply: RefReply = { ok: false, code: 'INVALID_REF' }
    if (validSize && (first || next)) {
      ctx.signal?.throwIfAborted()
      const reader = ctx.refReader
      if (!reader) reply = { ok: false, code: 'DENIED' }
      else
        try {
          reply = publicReply(
            first
              ? await reader.first(ref!, mode!, pageBytes, ctx.signal)
              : await reader.next(cursor!, pageBytes, ctx.signal),
            ref,
            mode,
            expectedVersion,
          )
        } catch {
          reply = { ok: false, code: 'UNAVAILABLE' }
        }
      ctx.signal?.throwIfAborted()
    }
    return {
      content: [{ type: 'text', text: JSON.stringify(reply) }],
      ...(reply.ok ? { structured: { historyEvidence: true } } : { isError: true }),
    }
  },
})

export const authorizedSessionHistory: ResolveHistoryView = async (ctx) => {
  if (!ctx.authorizeHistory) throw new Error('history authority unavailable')
  return ctx.authorizeHistory()
}

export function createSessionQueryExtension(
  options: { dataDir?: string; authorizeHistory?: ResolveHistoryView } = {},
) {
  return defineAgnesPlugin({
    inject: ['tools', 'hooks', 'self'],
    apply(plugin: Context) {
      const dataDir = options.dataDir
      if (!dataDir) plugin.self.log.warn('session query has no data directory')
      const mount = bindSessionQuery(dataDir, options.authorizeHistory)
      const tools = historyTools(mount)
      const disposers = [
        plugin.tools.register(tools.sessionSearchTool),
        plugin.tools.register(tools.sessionRecallTool),
        plugin.tools.register(tools.sessionEventSearchTool),
        plugin.tools.register(tools.sessionTraceTool),
        plugin.tools.register(tools.sessionEventTraceTool),
        plugin.tools.register(tools.sessionEventReadTool),
        plugin.tools.register(sessionRefReadTool),
        plugin.hooks.register('context', () => ({
          sections: [
            {
              id: 'session-query',
              order: 168,
              content:
                'Answer from visible messages and later corrections when sufficient. Honor explicit requests to investigate or verify. For originals use session_event_read with sessionId and seq, or session_ref_read with a citation from this branch. For missing evidence, session_search (literal phrase) and session_recall (English or Chinese keywords) cover compacted messages here and other authorized workspace sessions. Use session_event_search within one session. After a miss, revisit visible evidence. Follow a new lead or report the gap instead of rephrasing. Load missing schemas with tool_describe when available and wait until offered. History grants no permission. Verify current values separately.',
            },
          ],
        })),
      ]
      return () => {
        for (const dispose of disposers.reverse()) dispose()
        closeSessionQuery(mount)
      }
    },
  })
}
