import type { PageSessionMeta, SessionGroupsResult, SessionSidebarListParams } from '@agnes/protocol'
import type { SidebarGroupState, SidebarPaging } from '@agnes/web-units/shell'

/** The server returns a session group one page at a time; 「展开显示」 adds one page per click. */
const PAGE_ROWS = 5
const INVALID_PAGE = 'SESSION_SIDEBAR_PAGE_INVALID'

const pagesOf = (rows: number): number => Math.max(1, Math.ceil(rows / PAGE_ROWS))

type Row = PageSessionMeta['items'][number]

type Group = SidebarGroupState & {
  generation: number
  firstNext?: string | undefined
  pageRevision?: string | undefined
  pending?: Promise<void> | undefined
  appending?: boolean
  retryAppend?: boolean
  /**
   * How many pages the user keeps open with 「展开显示」. A list change makes the page cursors stale,
   * so the group rereads its first page; `restorePages` then loads the rest back, which keeps the
   * rows the user opened instead of folding them away whenever a session is created or a message
   * arrives. Collapsing the group puts it back to one page.
   */
  openPages: number
}
type PageStage = {
  page: Pick<Group, 'total' | 'revision' | 'next' | 'firstNext' | 'pageRevision'> & { items: Row[] }
  previous: Map<string, Row>
  seenIds: Set<string>
  cursors: Set<string>
}
type Port = {
  groups(): Promise<SessionGroupsResult>
  list(input: SessionSidebarListParams): Promise<PageSessionMeta>
}

/** Per-page state only. It does not own the selected conversation or cache unloaded sessions. */
export function createSidebarPagination(
  port: Port,
  changed: () => void,
  errorText: (error: unknown) => string,
  /**
   * Groups that render as their own sidebar section (currently the managed chats workspace). They
   * never take the automatic first expansion; the caller maps them from workspace metadata.
   */
  isLeadingGroup: (group: Pick<SidebarGroupState, 'groupId' | 'workspaceId'>) => boolean = () => false,
) {
  let groups: Group[] = [],
    ready = false,
    loading = false,
    error: string | undefined
  let epoch = 0,
    mutations = 0,
    initialised = false,
    touched = false,
    refreshRows = false,
    refreshingMetadata = false,
    refreshing: Promise<void> | undefined
  const snapshot = (): SidebarPaging => ({
    groups: groups.map(
      ({
        generation: _g,
        firstNext: _f,
        pageRevision: _r,
        pending: _p,
        appending,
        retryAppend: _a,
        openPages: _o,
        ...view
      }) => ({
        ...view,
        // Waiting for the summary is part of an open group's background refresh too.
        loading: view.loading || (loading && view.opened),
        refreshing: loading && view.refreshing === true && !appending,
      }),
    ),
    ready,
    loading,
    ...(error ? { error } : {}),
  })
  const rows = () => groups.flatMap((group) => group.items)
  const failCode = (value: unknown): string | undefined => (value as { data?: { code?: string } })?.data?.code
  /**
   * Reads one page. The guards in `load` decide when a caller may ask for it.
   *
   * A `sink` stages the rows instead of writing them to `group.items`: a refresh that rereads a
   * multi-page group keeps the opened rows on screen and commits the whole staged list at once, so
   * the intermediate one-page list never renders (and never collapses the group).
   */
  const readPage = (group: Group, append: boolean, sink?: PageStage): Promise<void> => {
    const pageState = sink?.page ?? group
    if (group.pending) return group.pending
    if (!group.opened || !group.ready || (append && (!pageState.next || group.stale)))
      return Promise.resolve()
    const generation = ++group.generation,
      connection = epoch,
      cursor = append ? pageState.next : undefined
    group.loading = true
    group.appending = append && !sink
    delete group.error
    delete group.retryAppend
    if (!sink) changed()
    const current = () =>
      epoch === connection && group.generation === generation && groups.includes(group) && group.opened
    const pending = Promise.resolve().then(async () => {
      try {
        const page = await port.list({
          sidebar: { groupId: group.groupId },
          limit: PAGE_ROWS,
          ...(cursor ? { cursor } : {}),
        })
        if (!current()) return
        if (page.total === undefined || page.revision === undefined || page.items.length > PAGE_ROWS)
          throw new Error(sink ? INVALID_PAGE : 'SESSION_SIDEBAR_UNAVAILABLE')
        if (sink) {
          if (
            (append && (page.revision !== pageState.pageRevision || page.total !== pageState.total)) ||
            (!page.items.length && (append || page.next !== undefined || page.total !== 0)) ||
            (page.next !== undefined && (!page.next || sink.cursors.has(page.next)))
          )
            throw new Error(INVALID_PAGE)
          if (page.next !== undefined) sink.cursors.add(page.next)
          for (const { sessionId } of page.items) {
            if (sink.seenIds.has(sessionId)) throw new Error(INVALID_PAGE)
            sink.seenIds.add(sessionId)
          }
        } else if (append && page.revision !== pageState.pageRevision) {
          group.stale = true
          return
        }
        const old = sink?.previous ?? new Map(group.items.map((row) => [row.sessionId, row]))
        const incoming = page.items.map((row) => {
          const previous = old.get(row.sessionId)
          return previous && JSON.stringify(previous) === JSON.stringify(row) ? previous : row
        })
        if (!sink && append && incoming.some((row) => old.has(row.sessionId))) {
          group.stale = true
          return
        }
        if (sink) sink.page.items.push(...incoming)
        else group.items = append ? [...group.items, ...incoming] : incoming
        pageState.total = page.total
        pageState.revision = page.revision
        pageState.pageRevision = page.revision
        pageState.next = page.next
        group.loaded = true
        group.stale = false
        if (!append) pageState.firstNext = page.next
        // A full group has nothing left to restore; an appended page moves the target along.
        if (!sink && (append || page.next === undefined)) group.openPages = pagesOf(group.items.length)
      } catch (failure) {
        if (!current()) return
        group.retryAppend = append
        const staleCursor = failCode(failure) === 'SESSION_SIDEBAR_CURSOR_STALE'
        if (staleCursor && !sink) group.stale = true
        else {
          // A stale error offers reload, which would fold the retained pages instead of retrying them.
          if (sink && group.items.length > PAGE_ROWS) group.stale = false
          group.error = errorText(staleCursor ? new Error(INVALID_PAGE) : failure)
        }
      } finally {
        if (current()) {
          group.loading = false
          group.pending = undefined
          delete group.appending
          if (!sink || group.error || group.stale) changed()
        }
      }
    })
    group.pending = pending
    return pending
  }
  const load = (group: Group, append = false): Promise<void> => {
    // A summary read may replace the cursor even before a page request starts. A refresh that has
    // just read its first page from that summary reads the rest through `restorePages` instead.
    if (append && refreshing) return refreshing
    return readPage(group, append)
  }
  /** Loads the pages an automatic reread folded away back, until `pages` pages are showing again. */
  const restorePages = async (group: Group, pages: number, sink?: PageStage): Promise<boolean> => {
    const page = sink?.page ?? group
    // `readPage` answers without a request while its own guards hold (an unready summary, a page
    // already in flight), so stop as soon as a read adds no row: a guarded no-op must not spin here.
    while (group.opened && page.next && !group.stale && !group.error && pagesOf(page.items.length) < pages) {
      const before = page.items.length
      const generation = group.generation
      await readPage(group, true, sink)
      if (sink && group.generation !== generation + 1) return false
      if (page.items.length === before) return false
    }
    return true
  }
  const invalidate = (group: Group) => {
    delete group.retryAppend
    delete group.error
    group.generation++
    group.pending = undefined
    delete group.appending
    group.loading = false
  }
  const refresh = (metadata = false): Promise<void> => {
    if (refreshing) {
      // Focus and visibility can request the same metadata already being read.
      refreshRows ||= metadata && !refreshingMetadata
      return refreshing
    }
    refreshRows ||= metadata
    const connection = epoch,
      mutation = mutations,
      readRows = refreshRows
    refreshRows = false
    refreshingMetadata = readRows
    // A staged reread changes stale before it replaces the visible pages.
    for (const group of groups) group.refreshing = group.loaded && !group.stale
    loading = true
    error = undefined
    changed()
    const pending = Promise.resolve().then(async () => {
      try {
        const summary = await port.groups()
        if (connection !== epoch || mutation !== mutations) return
        const old = new Map(groups.map((group) => [group.groupId, group]))
        const reload: Group[] = []
        const reread: { group: Group; pages: number }[] = []
        groups = summary.items.map((item) => {
          const group = old.get(item.groupId) ?? {
            ...item,
            items: [],
            // The pinned area at the top is shown open; workspace groups start collapsed.
            opened: item.groupId === 'pinned',
            loaded: false,
            loading: false,
            generation: 0,
            openPages: 1,
          }
          if (group.stale || group.revision !== item.revision) {
            invalidate(group)
            group.stale = true
            // 列表变了就替用户重读首页，不再让人点「重新加载」；随后把用户展开的页数补回来，
            // 新建会话或发消息不会把列表折回收起状态。
            if (group.opened && item.ready) {
              reread.push({ group, pages: group.openPages })
              reload.push(group)
            }
          }
          // Counts alongside retained multi-page rows belong to that page's snapshot.
          const total = group.stale && group.items.length > PAGE_ROWS ? group.total : item.total
          const revision = group.stale && group.items.length > PAGE_ROWS ? group.revision : item.revision
          delete group.initializationError
          Object.assign(group, item, { total, revision })
          // Revisions cover paging, not every metadata edit; focus/reconnect explicitly reread rows.
          if (
            group.opened &&
            group.ready &&
            !group.pending &&
            (!group.loaded || readRows) &&
            group.items.length <= PAGE_ROWS
          )
            reload.push(group)
          return group
        })
        ready = summary.ready
        if (!initialised && ready) {
          initialised = true
          if (!touched) {
            // The first workspace opens by default; 置顶 and 临时会话 never do.
            const first = groups.find(
              (group) => group.groupId !== 'pinned' && !isLeadingGroup(group) && group.total > 0,
            )
            if (first) {
              first.opened = true
              reload.push(first)
            }
          }
        }
        changed()
        // A reread group stages its whole multi-page list off-screen and commits once; every other
        // group reads its first page straight into the visible list.
        const rereading = new Set(reread.map(({ group }) => group))
        await Promise.all([
          ...[...new Set(reload)].filter((group) => !rereading.has(group)).map((group) => load(group)),
          ...reread.map(async ({ group, pages }) => {
            const staged: PageStage = {
              page: { items: [], total: group.total, revision: group.revision },
              previous: new Map(group.items.map((row) => [row.sessionId, row])),
              seenIds: new Set(),
              cursors: new Set(),
            }
            const current = () =>
              connection === epoch &&
              mutation === mutations &&
              groups.includes(group) &&
              group.opened &&
              group.openPages >= pages
            const generation = group.generation
            await readPage(group, false, staged)
            if (!current() || group.generation !== generation + 1) return
            if (!group.error && !group.stale && !(await restorePages(group, pages, staged))) return
            // A failed or stale staged read keeps the rows already on screen; the next refresh retries.
            if (!current() || group.error || group.stale) return
            Object.assign(group, staged.page)
            if (!group.next) group.openPages = pagesOf(group.items.length)
            changed()
          }),
        ])
      } catch (failure) {
        if (connection === epoch) error = errorText(failure)
      } finally {
        if (connection === epoch) {
          loading = false
          refreshing = undefined
          if (mutation !== mutations || refreshRows) await refresh(readRows)
          else changed()
        }
      }
    })
    refreshing = pending
    return pending
  }
  return {
    snapshot,
    rows,
    refresh,
    patch(row: PageSessionMeta['items'][number]) {
      for (const group of groups) {
        if (!group.items.some((previous) => previous.sessionId === row.sessionId)) continue
        // Fence older replies without discarding loaded pages, cursors or an idle retry state.
        if (group.pending) invalidate(group)
        group.items = group.items.map((previous) => (previous.sessionId === row.sessionId ? row : previous))
      }
      changed()
    },
    async created(workspaceId: string) {
      touched = true
      // The refresh caused by the new session opens the group and restores the pages the user had
      // open; this only has to make sure the group exists and shows its first page.
      await refresh()
      const group = groups.find((item) => item.groupId === workspaceId)
      if (!group) return
      group.opened = true
      if (!group.loaded || group.stale || group.error) {
        invalidate(group)
        await load(group)
      }
      await restorePages(group, group.openPages)
    },
    reset() {
      epoch++
      refreshing = undefined
      refreshRows = false
      loading = false
      for (const group of groups) {
        invalidate(group)
        group.stale = group.loaded
      }
    },
    async action(id: string, action: 'toggle' | 'more' | 'collapse' | 'reload' | 'retry'): Promise<void> {
      const group = groups.find((item) => item.groupId === id)
      if (!group) return
      touched = true
      if (action === 'toggle') {
        group.opened = !group.opened
        if (!group.opened) {
          invalidate(group)
          group.items = []
          group.loaded = false
          group.refreshing = false
          group.stale = false
          group.openPages = 1
          delete group.next
          delete group.firstNext
          delete group.pageRevision
          delete group.error
          changed()
          return
        }
        changed()
        await load(group)
        return
      }
      if (action === 'collapse') {
        invalidate(group)
        group.items = group.items.slice(0, PAGE_ROWS)
        group.next = group.firstNext
        group.openPages = 1
        changed()
        if (group.stale) await load(group)
      } else if (action === 'reload') {
        invalidate(group)
        // Reading the first page again is the fold the user asked for; nothing is left to restore.
        group.openPages = 1
        await load(group)
      } else if (action === 'more') {
        const connection = epoch,
          mutation = mutations,
          pages = pagesOf(group.items.length) + 1
        group.openPages = pages
        // Opening a session or focusing the frame can refresh the cursor between pointerdown and click.
        while (refreshing) {
          await refreshing
          if (
            connection !== epoch ||
            mutation !== mutations ||
            !groups.includes(group) ||
            !group.opened ||
            group.openPages < pages
          )
            return
        }
        if (!group.ready || error || group.error) return
        if (group.stale) await load(group)
        if (connection === epoch && groups.includes(group) && group.opened)
          await restorePages(group, group.openPages)
        if (mutation !== mutations) return
        if (connection === epoch && groups.includes(group) && group.opened && group.stale) {
          await load(group)
          if (
            connection === epoch &&
            mutation === mutations &&
            groups.includes(group) &&
            group.opened &&
            group.openPages >= pages
          )
            await restorePages(group, pages)
        }
      } else {
        if (group.items.length > PAGE_ROWS || group.stale) {
          // A failed staged refresh retained the old rows and cursor together. Rebuild the opened
          // pages through the same staging path instead of appending to that older snapshot.
          group.stale = true
          await refresh()
          return
        }
        await load(group, !group.stale && group.retryAppend === true)
        // 追加页遇到过期游标时同样自动重读首页，不把「请重新加载」抛给用户。
        if (group.stale && group.opened) await refresh()
      }
    },
    /** A locally persisted message must fence a page already in flight before the summary arrives. */
    invalidateSession(
      id: string,
      cwd?: string,
      workspaces: readonly { path: string; workspaceId?: string }[] = [],
      workspaceId?: string,
    ) {
      mutations++
      const groupId = workspaceId ?? workspaces.find((row) => row.path === cwd)?.workspaceId ?? 'unassigned'
      for (const group of groups)
        if (group.groupId === groupId || group.items.some((row) => row.sessionId === id)) {
          invalidate(group)
          group.refreshing = false
          group.stale = true
        }
    },
  }
}
