import { createHash } from 'node:crypto'
import type { ToolContext, ToolResult } from '@agnes/extension-api'
import {
  HISTORY_DENIED,
  HISTORY_FAILED,
  HISTORY_INVALID_QUERY,
  HISTORY_NARROW,
  HISTORY_NOT_FOUND,
  HISTORY_UNAVAILABLE,
  HISTORY_UNMOUNTED,
  type HistoryAccess,
  HistoryIndex,
  HistoryIndexError,
  type HistoryItem,
  type HistoryPage,
  type HistoryView,
  historyIdentity,
  type LineageNode,
  modelEventBody,
  type StoredEvent,
} from '@agnes/history-index'

export type ResolveHistoryView = (ctx: ToolContext) => Promise<HistoryView>
export type QueryMount = {
  dataDir: string | undefined
  authorize: ResolveHistoryView | undefined
  index?: HistoryIndex
}
let defaultMount: QueryMount | undefined

export function mountSessionQuery(dataDir: string): void {
  closeSessionQuery()
  const mount = bindSessionQuery(dataDir)
  mount.index = HistoryIndex.openV2(dataDir)
}

export function bindSessionQuery(dataDir?: string, authorize?: ResolveHistoryView): QueryMount {
  const mount = { dataDir, authorize }
  defaultMount = mount
  return mount
}

export function closeSessionQuery(mount = defaultMount): void {
  if (!mount) return
  mount.index?.close()
  mount.dataDir = undefined
  delete mount.index
  if (defaultMount === mount) defaultMount = undefined
}

function textResult(text: string, isError = false): ToolResult {
  return isError
    ? { content: [{ type: 'text', text }], isError: true }
    : { content: [{ type: 'text', text }] }
}

function evidence(text: string): ToolResult {
  return { ...textResult(text), structured: { historyEvidence: true } }
}

function fail(error: unknown): ToolResult {
  if (error instanceof HistoryIndexError) {
    if (error.code === 'DENIED') return textResult(HISTORY_DENIED, true)
    if (error.code === 'NOT_FOUND') return textResult(HISTORY_NOT_FOUND, true)
    if (error.code === 'INVALID_QUERY') return textResult(HISTORY_INVALID_QUERY, true)
    if (error.code === 'UNMOUNTED') return textResult(HISTORY_UNMOUNTED, true)
  }
  return textResult(HISTORY_FAILED, true)
}

function ready(mount?: QueryMount): HistoryIndex {
  if (!mount?.dataDir) throw new HistoryIndexError('UNMOUNTED')
  mount.index ??= HistoryIndex.openV2(mount.dataDir)
  mount.index.sync(mount.dataDir)
  return mount.index
}

type Access = Extract<HistoryAccess, { kind: 'caller' }>
async function queryHistory(
  mount: QueryMount | undefined,
  ctx: ToolContext,
  target: string,
  seq: number | undefined,
  run: (index: HistoryIndex, access: Access) => ToolResult,
): Promise<ToolResult> {
  try {
    const resolveView = mount?.authorize
    const access: Access = {
      kind: 'caller',
      self: ctx.session.key,
      workspace: ctx.session.workspaceRoot,
      principal: '',
    }
    const dir = mount?.dataDir
    if (!dir) throw new HistoryIndexError('UNMOUNTED')
    const identity = historyIdentity(dir, access.self)
    if (!identity) throw new HistoryIndexError('DENIED')
    if (identity.format === 1) {
      if (ctx.refReader) throw new HistoryIndexError('DENIED')
      const index = ready(mount)
      return index.readSnapshot(() => {
        const principal = index.legacyCaller(access.self, identity.incarnation)
        return run(index, { ...access, principal })
      })
    }
    if (!resolveView) throw new HistoryIndexError('DENIED')
    const view = await resolveView(ctx).catch(() => {
      throw new HistoryIndexError('DENIED')
    })
    const index = ready(mount)
    if (
      index !== mount?.index ||
      view.session !== access.self ||
      view.incarnation !== identity.incarnation ||
      view.lane !== ctx.session.lane ||
      view.workspace !== access.workspace ||
      view.purpose !== 'search'
    )
      throw new HistoryIndexError('DENIED')
    const result = await index.withView(view, target, () => run(index, access), seq)
    if (index !== mount.index || !view.current()) throw new HistoryIndexError('DENIED')
    return result
  } catch (error) {
    return fail(error)
  }
}

function renderItems(items: HistoryItem[], withSeq: boolean): string {
  const labels = {
    events: 'Event matches',
    wording: 'Matches the current prompt wording',
    derived: 'Derived records',
    inbox: 'Queued inputs',
  }
  return items
    .map((item, i) => {
      const group = item.group && item.group !== items[i - 1]?.group ? labels[item.group] + '\n' : ''
      const details = item.group && i > 0 ? '' : `\ntitle: ${item.title}\nworkspace: ${item.workspace}`
      const head =
        withSeq && item.seq !== undefined
          ? `session ${item.sessionId} #${item.seq} ${item.type ?? ''}`
          : `session ${item.sessionId}`
      // A session search groups hits by session. Preserve the locator for this hit,
      // but never invent an event for a title-only match.
      const event = !withSeq && item.seq !== undefined ? `\nevent: #${item.seq} ${item.type ?? ''}` : ''
      const time = item.seq !== undefined && item.ts ? `\nrecorded: ${item.ts}` : ''
      const span = item.sourceSpan
      const match = span
        ? `original passage (block ${span.block}, UTF-8 bytes ${span.startByte}..${span.endByte}, end exclusive): ${JSON.stringify(item.snippet)}`
        : 'match: ' + item.snippet
      return `${group}${head}${details}\n${match}${event}${time}`
    })
    .join('\n\n')
}

function renderPage(page: HistoryPage, kind: 'search' | 'recall' | 'events'): ToolResult {
  const scope =
    kind === 'events'
      ? 'Searched authorized events in the requested session.'
      : 'Searched other authorized workspace sessions and only compacted originals on this lane. Visible messages here are excluded.'
  const parts = []
  if (page.partial && !page.items.length)
    return textResult(`Chinese history indexing is still in progress. Results are incomplete. ${scope}`)
  if (page.truncated && !page.items.length)
    return textResult(
      `No match in the indexed text or checked passages. Long messages were only partly searched. ${scope}`,
    )
  if (!page.items.length) {
    parts.push(
      `No matching history. ${scope}`,
      'Review visible messages and corrections. Verify via sessionId and seq or a local citation. Follow a new lead or report the gap.',
    )
  } else {
    parts.push(scope, renderItems(page.items, kind !== 'search'))
    if (kind === 'search')
      parts.push(
        'One match per session. Use the excerpt when it answers the question. Read further only for missing context, corrections or explicit verification. A long event preview can end before this match.',
      )
    if (page.truncated || page.next) parts.push(HISTORY_NARROW)
  }
  if (page.partial) parts.push('Chinese history indexing is still in progress.')
  const direct = kind === 'events' && page.items.some((item) => item.sourceSpan)
  return {
    ...textResult(parts.join('\n\n')),
    structured: { historyMatches: page.items.length, ...(direct && { originalPassage: true }) },
  }
}

function renderNode(node: LineageNode): string {
  return node.kind === 'unavailable'
    ? HISTORY_UNAVAILABLE
    : `${node.session.sessionId} ${node.session.title}`.trim()
}

function brief(event: StoredEvent, limit = 160): string {
  const end = /[\uDC00-\uDFFF]/u.test(event.text[limit - 1] ?? '') ? limit - 2 : limit - 1
  const text = event.text.length > limit ? `${event.text.slice(0, end)}…` : event.text
  return `#${event.seq} ${event.type} ${text}`.trim()
}

function windowCount(value: number | undefined): number {
  if (value === undefined || !Number.isSafeInteger(value) || value < 0) return 0
  return Math.min(value, 20)
}

function findHistory(
  kind: 'search' | 'recall',
  query: string,
  limit: number,
  ctx: ToolContext,
  mount = defaultMount,
): Promise<ToolResult> {
  return queryHistory(mount, ctx, '', undefined, (index, access) => {
    const page = index.query({
      access,
      kind,
      query,
      title: '',
      workspace: '',
      sessionId: '',
      omitSelf: true,
      compactedSelfLane: ctx.session.lane,
      limit,
    })
    return renderPage(page, kind)
  })
}

export function runSessionSearch(query: string, ctx: ToolContext, mount = defaultMount): Promise<ToolResult> {
  return findHistory('search', query, 20, ctx, mount)
}

export function runSessionRecall(
  query: string,
  limit: number | undefined,
  ctx: ToolContext,
  mount = defaultMount,
): Promise<ToolResult> {
  return findHistory('recall', query, limit ?? 8, ctx, mount)
}

export function runSessionEventSearch(
  sessionId: string,
  query: string,
  ctx: ToolContext,
  mount = defaultMount,
  seq?: number,
): Promise<ToolResult> {
  return queryHistory(mount, ctx, sessionId, undefined, (index, access) => {
    if (sessionId !== access.self && !index.canRead(sessionId, access)) throw new HistoryIndexError('DENIED')
    const page = index.query({
      access,
      kind: 'search',
      query,
      title: '',
      workspace: '',
      sessionId,
      omitSelf: false,
      ...(seq !== undefined
        ? { seq }
        : sessionId === access.self
          ? { eventTurn: ctx.session.turn ?? 0 }
          : {}),
      limit: 20,
    })
    return renderPage(page, 'events')
  })
}

export function runSessionTrace(
  sessionId: string,
  ctx: ToolContext,
  mount = defaultMount,
): Promise<ToolResult> {
  return queryHistory(mount, ctx, '', undefined, (index, access) => {
    const trace = index.traceSession(access, sessionId)
    const title = trace.session?.title ? ` ${trace.session.title}` : ''
    const lines = [
      `session ${sessionId}${title}`,
      'ancestors:',
      ...(trace.ancestors.length ? trace.ancestors.map((node) => `  ${renderNode(node)}`) : ['  none']),
      'descendants:',
      ...(trace.descendants.length ? trace.descendants.map((node) => `  ${renderNode(node)}`) : ['  none']),
    ]
    if (trace.truncated) lines.push(HISTORY_NARROW)
    return evidence(lines.join('\n'))
  })
}

export function runSessionEventTrace(
  sessionId: string,
  seq: number,
  ctx: ToolContext,
  mount = defaultMount,
): Promise<ToolResult> {
  return queryHistory(mount, ctx, sessionId, seq, (index, access) => {
    const trace = index.traceEvent(access, sessionId, seq)
    const sources = trace.sources.map((source) =>
      source.kind === 'unavailable' ? `  ${HISTORY_UNAVAILABLE}` : `  ${brief(source.event)}`,
    )
    const cited = trace.citedBy.map((event) => `  ${brief(event)}`)
    return evidence(
      [
        `event ${sessionId} #${trace.event.seq} ${trace.event.type}`,
        'sources:',
        ...(sources.length ? sources : ['  none']),
        'cited by:',
        ...(cited.length ? cited : ['  none']),
      ].join('\n'),
    )
  })
}

export function runSessionEventRead(
  sessionId: string,
  seq: number,
  before: number | undefined,
  after: number | undefined,
  ctx: ToolContext,
  mount = defaultMount,
  neighbors: 'events' | 'messages' = 'events',
): Promise<ToolResult> {
  return queryHistory(mount, ctx, sessionId, seq, (index, access) => {
    const messages = neighbors === 'messages'
    const around = messages && before === undefined && after === undefined ? 2 : 0
    const read = index.readEvent(
      access,
      sessionId,
      seq,
      windowCount(before ?? around),
      windowCount(after ?? around),
      neighbors,
    )
    const identity = mount?.dataDir && historyIdentity(mount.dataDir, sessionId)
    const scoped = identity && identity.format === 2
    const version =
      (scoped ? 'scoped-v1:' : 'legacy:') +
      createHash('sha256')
        .update(
          JSON.stringify(
            scoped
              ? [sessionId, identity.incarnation, seq, read.event.body]
              : [sessionId, seq, read.event.body],
          ),
        )
        .digest('hex')
    const lines = [
      `event ${read.event.sessionId} #${read.event.seq} ${read.event.type}`,
      `freshness: ${scoped ? 'historical' : 'unknown'}\nversion: ${version}`,
      ...(read.event.ts ? ['recorded: ' + read.event.ts] : []),
      modelEventBody(read.event),
      ...(scoped ? ['generation: ' + index.generation()] : []),
    ]
    if (read.event.truncated) lines.push('[truncated]')
    // Spend at most the existing 20 x 160 character allowance per side on
    // fewer, more useful message previews. A preview never changes the target.
    for (const side of ['before', 'after'] as const) {
      const rows = read[side]
      if (!rows.length) continue
      const limit = messages ? Math.min(1024, Math.floor(3200 / rows.length)) : 160
      lines.push(side + ':', ...rows.map((event) => brief(event, limit)))
    }
    if (messages) lines.push('Nearby message previews only. Check a specific event by its number if needed.')
    else if (read.event.type !== 'user/message' && read.event.type !== 'assistant/message')
      lines.push(
        'For surrounding dialogue use neighbors="messages". Consecutive event numbers include internal steps.',
      )
    return evidence(lines.join('\n'))
  })
}
