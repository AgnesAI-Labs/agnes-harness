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
  discoveryGroup: 'Session history (search compacted messages and earlier sessions, read and trace events)',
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
      'Search for a literal phrase in messages compacted out of this session and in earlier sessions in this workspace. Read-only. Use a more specific phrase if the result asks you to narrow the query.',
    parameters: Type.Object({ query }, { additionalProperties: false }),
    meta: READ_ONLY,
    async execute(args, ctx) {
      return runSessionSearch(args.query, ctx, mount)
    },
  })

  const sessionRecallTool = defineTool({
    name: 'session_recall',
    description:
      'Find compacted messages from this session and relevant events from earlier sessions in this workspace using English or Chinese keywords. Use session_event_read with a returned sessionId and seq to read the surrounding evidence.',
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
      'Search events in one authorized session for a literal phrase. Read-only. Pass a session id returned by session_search or session_trace. The phrase is text, not SQL.',
    parameters: Type.Object({ sessionId, query }, { additionalProperties: false }),
    meta: READ_ONLY,
    async execute(args, ctx) {
      return runSessionEventSearch(args.sessionId, args.query, ctx, mount)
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
      'Read one event and up to 20 neighboring events on each side in an authorized session. Read-only.',
    parameters: Type.Object(
      { sessionId, seq, before: window, after: window },
      { additionalProperties: false },
    ),
    meta: READ_ONLY,
    async execute(args, ctx) {
      return runSessionEventRead(args.sessionId, args.seq, args.before, args.after, ctx, mount)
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

function publicReply(reply: RefReply): RefReply {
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
    'Read the exact historical evidence for an issued reference. Use ref and mode for the first page, then only the returned cursor.',
  parameters: Type.Object(
    {
      ref: Type.Optional(Type.String()),
      mode: Type.Optional(Type.Union([Type.Literal('snapshot'), Type.Literal('current')])),
      cursor: Type.Optional(Type.String()),
      pageBytes: Type.Optional(Type.Integer({ minimum: 1, maximum: 8192 })),
    },
    { additionalProperties: false },
  ),
  meta: READ_ONLY,
  async execute(args, ctx) {
    const { ref, mode, cursor, pageBytes } = args
    const first =
      cursor === undefined &&
      typeof ref === 'string' &&
      /^r1\.[1-9a-z][0-9a-z]{0,5}\.(?:[1-9]|[1-9][0-9]|1[0-9]{2}|2[0-4][0-9]|25[0-6])$/u.test(ref) &&
      (mode === 'snapshot' || mode === 'current')
    const next = ref === undefined && mode === undefined && typeof cursor === 'string' && !!cursor
    const validSize =
      pageBytes === undefined || (Number.isSafeInteger(pageBytes) && pageBytes >= 1 && pageBytes <= 8192)
    let reply: RefReply = { ok: false, code: 'INVALID_REF' }
    if (validSize && (first || next)) {
      const reader = ctx.refReader
      if (!reader) reply = { ok: false, code: 'DENIED' }
      else
        try {
          reply = publicReply(
            first ? await reader.first(ref!, mode!, pageBytes) : await reader.next(cursor!, pageBytes),
          )
        } catch {
          reply = { ok: false, code: 'UNAVAILABLE' }
        }
    }
    return {
      content: [{ type: 'text', text: JSON.stringify(reply) }],
      ...(!reply.ok ? { isError: true } : {}),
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
                'Start with session_recall to find original messages compacted out of this session or relevant events from earlier workspace sessions using English or Chinese keywords or questions. Use session_event_read on a hit for surrounding context. For exact literal phrases, use session_search or session_event_search. Use session_trace and session_event_trace to inspect an authorized session. These tools are read-only and cannot run SQL.',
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
