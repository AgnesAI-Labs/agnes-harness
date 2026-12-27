import type { CallContext, LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import type { SessionLister, SessionMetaRow } from '@agnes/daemon-foundation/local/ports'
import { rpcError, type SessionListParams } from '@agnes/protocol'
import type { AgnesContext } from './agnes.js'

type Position = { key: string; at: string }
type ListQuery = Omit<Parameters<SessionLister['list']>[0], 'sessionIds'>

/** Private port installed with the default same-database archive and list path. */
export type SessionArchivedList = {
  decode(cursor: string | undefined): Position | undefined
  candidates(
    principalId: string,
    query: { q: string | undefined; cwd: string | undefined; after: Position | undefined; limit: number },
  ): Position[]
  activeIds(principalId: string, keys: readonly string[]): readonly string[]
}

type ListContext = Pick<
  AgnesContext,
  | 'lister'
  | 'sidebarSessions'
  | 'workspaces'
  | 'sessionOwnership'
  | 'sessionPageCandidates'
  | 'sessionArchivedList'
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
    const archived = p.q?.archivedOnly === true
    const archive = cx.sessionArchivedList
    if (archived && !archive)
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
    if (archived && archive) return listArchivedSessions(c, archive, cx.lister, query, enrich)
    const activeIds = (keys?: readonly string[]) =>
      ownerRead(() =>
        keys !== undefined && ownership.activePageIds
          ? ownership.activePageIds(principalId, keys)
          : ownership.activeSessionIds(principalId),
      )
    for (let attempt = 0; ; attempt += 1) {
      c.signal.throwIfAborted()
      const candidates = ownership.activePageIds
        ? ownerRead(() => cx.sessionPageCandidates?.(principalId, query))
        : undefined
      const sessionIds = activeIds(candidates)
      const scope = new Set(sessionIds)
      const { items, cursor } = await cx.lister.list({ ...query, sessionIds })
      const scoped = items.filter(({ sessionId }) => scope.has(sessionId))
      const active = new Set(activeIds(scoped.map(({ sessionId }) => sessionId)))
      const visible = scoped.filter(({ sessionId }) => active.has(sessionId))
      if (cursor !== undefined && visible.length !== items.length) {
        if (scoped.length !== items.length || attempt > 0) throw ownerUnavailable()
        // The cursor is opaque. Re-read the same page using current ownership instead of
        // returning a continuation that may refer to a withdrawn session.
        continue
      }
      const keys = visible.map(({ sessionId }) => sessionId)
      c.beforeRespond?.(() => {
        const approved = new Set(activeIds(keys))
        if (keys.some((key) => !approved.has(key))) throw ownerUnavailable()
      })
      return { items: visible.map(enrich), ...(cursor !== undefined ? { next: cursor } : {}) }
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

function checkProgress(rows: readonly Position[], after: Position | undefined) {
  for (const row of rows) {
    if (after && (row.at > after.at || (row.at === after.at && row.key <= after.key)))
      throw ownerUnavailable()
    after = row
  }
}

async function listArchivedSessions(
  call: CallContext,
  archive: SessionArchivedList,
  lister: SessionLister,
  query: ListQuery,
  enrich: (item: SessionMetaRow) => SessionMetaRow,
) {
  const { principalId } = call.conn
  const limit = query.limit ?? 50
  let after = archive.decode(query.cursor)
  let page: Array<{ position: Position; item: SessionMetaRow }> = []
  let lookahead: Position | undefined
  const active = (positions: readonly Position[]) => {
    if (call.signal.aborted) throw ownerUnavailable()
    const keys = positions.map(({ key }) => key)
    return new Set(ownerRead(() => archive.activeIds(principalId, keys)))
  }

  for (;;) {
    if (call.signal.aborted) throw ownerUnavailable()
    const kept = page.length
    const remaining = limit - kept
    const candidates = ownerRead(() =>
      archive.candidates(principalId, { q: query.q, cwd: query.cwd, after, limit: remaining + 1 }),
    )
    checkProgress(candidates, after)
    const batch = candidates.slice(0, remaining)
    const alreadyListed = new Set(page.map(({ position }) => position.key))
    const approved = batch.length ? active(batch) : new Set<string>()
    const selected = batch.filter(({ key }) => approved.has(key) && !alreadyListed.has(key))
    if (selected.length) {
      const { items } = await lister.list({
        sessionIds: selected.map(({ key }) => key),
        limit: selected.length,
        ...(query.includePromptTitles !== undefined
          ? { includePromptTitles: query.includePromptTitles }
          : {}),
      })
      const byKey = new Map(items.map((item) => [item.sessionId, item]))
      for (const position of selected) {
        const item = byKey.get(position.key)
        if (item) page.push({ position, item })
      }
    }

    const extra = candidates[remaining]
    const checked = [...page.map(({ position }) => position), ...(extra ? [extra] : [])]
    const visible = active(checked)
    page = page.filter(({ position }) => visible.has(position.key))
    lookahead = extra && !alreadyListed.has(extra.key) && visible.has(extra.key) ? extra : undefined
    if (!candidates.length || (lookahead && page.length === limit)) break
    if (!extra && page.length === kept + batch.length) break
    // Advance privately over the visited batch and query again for the next eligible row.
    // A removed lookahead can leave a gap containing a newly eligible row.
    after = batch.at(-1) ?? extra
  }

  const checked = [...page.map(({ position }) => position), ...(lookahead ? [lookahead] : [])]
  const last = page.at(-1)?.position
  const items = page.map(({ item }) => enrich({ ...item, archived: true }))
  call.beforeRespond?.(() => {
    const visible = active(checked)
    if (checked.some(({ key }) => !visible.has(key))) throw ownerUnavailable()
  })
  return { items, ...(lookahead && last ? { next: JSON.stringify([last.at, last.key]) } : {}) }
}
