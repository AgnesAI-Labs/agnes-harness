import type { LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import type { SessionMetaRow } from '@agnes/daemon-foundation/local/ports'
import { rpcError, type SessionListParams } from '@agnes/protocol'
import type { AgnesContext } from './agnes.js'

type ListContext = Pick<
  AgnesContext,
  'lister' | 'sidebarSessions' | 'workspaces' | 'sessionOwnership' | 'sessionPageCandidates'
>

export function supportsSessionExactLookup(
  cx: Pick<AgnesContext, 'lister' | 'sessionPageCandidates' | 'sessionOwnership'>,
): boolean {
  return (
    !!cx.lister &&
    typeof cx.sessionPageCandidates === 'function' &&
    typeof cx.sessionOwnership?.activePageIds === 'function'
  )
}

export function registerSessionList(ep: LocalEndpoint, cx: ListContext) {
  ep.register('_agnes/v1/session.list', async (params, c) => {
    const p = params as SessionListParams
    const { principalId } = c.conn
    if ('sidebar' in p) {
      if (!cx.sidebarSessions) throw rpcError('SEMANTIC_REJECTED', { code: 'SESSION_SIDEBAR_UNAVAILABLE' })
      return cx.sidebarSessions.list(principalId, {
        groupId: p.sidebar.groupId,
        ...(p.cursor !== undefined ? { cursor: p.cursor } : {}),
        ...(p.limit !== undefined ? { limit: p.limit } : {}),
      })
    }
    if (p.q?.archivedOnly === true)
      throw rpcError('SEMANTIC_REJECTED', { code: 'SESSION_ARCHIVED_LIST_UNAVAILABLE' })
    const exactId = p.q?.exactSessionId
    if (exactId !== undefined && !supportsSessionExactLookup(cx))
      throw rpcError('SEMANTIC_REJECTED', { code: 'SESSION_EXACT_LOOKUP_UNAVAILABLE' })
    if (!cx.lister) throw rpcError('INTERNAL_ERROR', { code: 'NO_LISTER' })
    const ownership = cx.sessionOwnership
    if (!ownership) return { items: [] }
    const enrich = (item: SessionMetaRow) => {
      const fork = ownerRead(() => ownership.lineage(item.sessionId))
      const extra = cx.workspaces.extraRoots(item.sessionId)
      const listed = extra.length > 0 ? { ...item, additionalDirectories: [...extra] } : item
      return fork ? { ...listed, parent: fork.parent, forkAt: fork.forkAt } : listed
    }
    const titles = p.includePromptTitles !== undefined ? { includePromptTitles: p.includePromptTitles } : {}
    if (exactId !== undefined) {
      const active = () =>
        ownerRead(() => ownership.activePageIds?.(principalId, [exactId]).includes(exactId))
      if (!active()) return { items: [] }
      const { items } = await cx.lister.list({ ...titles, sessionIds: [exactId], limit: 1 })
      if (!active()) return { items: [] }
      const match = items.find(({ sessionId }) => sessionId === exactId)
      return { items: match ? [enrich(match)] : [] }
    }
    const q = p.q?.text ?? p.q?.prefix
    // A deleted workspace can still match its recorded path even when it no longer resolves.
    const typed = p.q?.cwd
    const resolved = typed ? await cx.workspaces.validate(typed).catch(() => undefined) : undefined
    const cwd = resolved?.path ?? typed
    const query = {
      ...titles,
      ...(q !== undefined ? { q } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      ...(p.cursor !== undefined ? { cursor: p.cursor } : {}),
      ...(p.limit !== undefined ? { limit: p.limit } : {}),
    }
    const candidates = ownership.activePageIds
      ? ownerRead(() => cx.sessionPageCandidates?.(principalId, query))
      : undefined
    const activeIds = (keys?: readonly string[]) =>
      ownerRead(() =>
        keys !== undefined && ownership.activePageIds
          ? ownership.activePageIds(principalId, keys)
          : ownership.activeSessionIds(principalId),
      )
    const sessionIds = activeIds(candidates)
    const scope = new Set(sessionIds)
    const { items, cursor } = await cx.lister.list({ ...query, sessionIds })
    const scoped = items.filter(({ sessionId }) => scope.has(sessionId))
    const active = new Set(activeIds(scoped.map(({ sessionId }) => sessionId)))
    const visible = scoped.filter(({ sessionId }) => active.has(sessionId))
    // An opaque cursor may name a row that lost access while titles or worker state were loading.
    if (cursor !== undefined && visible.length !== items.length) throw ownerUnavailable()
    return {
      items: visible.map(enrich),
      ...(cursor !== undefined ? { next: cursor } : {}),
    }
  })
}

function ownerUnavailable() {
  return rpcError('CAPABILITY_DENIED', { method: 'session.list', reason: 'session owner unavailable' })
}

function ownerRead<T>(read: () => T): T {
  try {
    return read()
  } catch {
    throw ownerUnavailable()
  }
}
