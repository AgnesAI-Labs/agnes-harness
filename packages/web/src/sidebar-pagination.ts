import type { PageSessionMeta, SessionGroupsResult, SessionSidebarListParams } from '@agnes/protocol'
import type { SidebarGroupState, SidebarPaging } from '@agnes/web-units/shell'

/** The server returns a session group one page at a time; 「展开显示」 adds one page per click. */
const PAGE_ROWS = 5
const MAX_REFRESH_GROUPS = 8
const INVALID_PAGE = 'SESSION_SIDEBAR_PAGE_INVALID'

const pagesOf = (rows: number): number => Math.max(1, Math.ceil(rows / PAGE_ROWS))

type Row = PageSessionMeta['items'][number]
type Schedule = (read: () => Promise<void>) => Promise<void>

type Group = SidebarGroupState & {
  generation: number
  firstNext?: string | undefined
  pageRevision?: string | undefined
  replacementRevision?: string | undefined
  pending?: { done: Promise<void>; mergesTitleEdits: boolean } | undefined
  appending?: { refresh?: Schedule }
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
        replacementRevision: _replacement,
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
  const readPage = (group: Group, cursor?: string) =>
    port.list({ sidebar: { groupId: group.groupId }, limit: PAGE_ROWS, ...(cursor ? { cursor } : {}) })
  const applyPage = (group: Group, page: PageSessionMeta, append: boolean, sink?: PageStage) => {
    const pageState = sink?.page ?? group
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
    if (!append) pageState.firstNext = page.next
    if (!sink) {
      group.loaded = true
      group.stale = false
      if (!append) delete group.replacementRevision
      if (append || !page.next) group.openPages = pagesOf(group.items.length)
    }
  }
  const restorePages = async (group: Group, pages: number, current: () => boolean, initial: Row[]) => {
    const staged: PageStage = {
      page: { items: [], total: group.total, revision: group.revision },
      previous: new Map(initial.map((row) => [row.sessionId, row])),
      seenIds: new Set(),
      cursors: new Set(),
    }
    do {
      const cursor = staged.page.next
      const page = await readPage(group, cursor)
      if (!current()) return
      applyPage(group, page, cursor !== undefined, staged)
    } while (staged.page.next && pagesOf(staged.page.items.length) < pages)
    // A rename can arrive while the replacement is queued or any page is in flight.
    // The fresh pages own membership, order and sequence numbers. Carry over only the edited title.
    if (group.items !== initial) {
      const edits = new Map(group.items.map((row) => [row.sessionId, row]))
      staged.page.items = staged.page.items.map((item) => {
        const edit = edits.get(item.sessionId)
        if (
          !edit ||
          edit === staged.previous.get(item.sessionId) ||
          edit.generation !== item.generation ||
          edit.createdAt !== item.createdAt
        )
          return item
        const { title: _title, titleSource: _source, ...fresh } = item
        return {
          ...fresh,
          ...(edit.title !== undefined ? { title: edit.title } : {}),
          ...(edit.titleSource !== undefined ? { titleSource: edit.titleSource } : {}),
        }
      })
    }
    Object.assign(group, staged.page, { loaded: true, stale: false })
    delete group.replacementRevision
    if (!group.next) group.openPages = pagesOf(group.items.length)
  }
  const load = (
    group: Group,
    mode: 'first' | 'append' | 'reread' = 'first',
    schedule?: Schedule,
  ): Promise<void> => {
    if (group.pending) {
      if (schedule && group.appending) group.appending.refresh = schedule
      return group.pending.done
    }
    const append = mode === 'append'
    if (!group.opened || !group.ready || (append && !group.stale && !group.next)) return Promise.resolve()
    const generation = ++group.generation,
      connection = epoch,
      mutation = mutations,
      pages = group.openPages,
      initial = group.items
    let staging = mode === 'reread' || (append && group.stale === true)
    const owned = () => connection === epoch && group.generation === generation && groups.includes(group)
    const current = () =>
      owned() &&
      group.opened &&
      group.ready &&
      ((!schedule && !staging) || (mutation === mutations && group.openPages >= pages))
    group.loading = true
    if (append) group.appending = {}
    delete group.error
    delete group.retryAppend
    const restore = async () => {
      if (current()) await restorePages(group, pages, current, initial)
    }
    const read = async () => {
      try {
        if (!current()) return
        if (!staging) {
          try {
            const page = await readPage(group, append ? group.next : undefined)
            if (!current()) return
            if (!group.appending?.refresh) applyPage(group, page, append)
          } catch (failure) {
            if (!current() || failCode(failure) !== 'SESSION_SIDEBAR_CURSOR_STALE') throw failure
            group.stale = true
          }
          if (!append) return
          // A focus refresh that joined this append already awaits us, even on a stale cursor.
          const followUp = group.appending?.refresh
          if (!group.stale && !followUp) return
          staging = true
          if (followUp) {
            await followUp(restore)
            return
          }
          if (refreshing) await refreshing
        }
        await restore()
      } catch (failure) {
        if (!current()) return
        group.retryAppend = append && !staging && !group.appending?.refresh
        // A stale error offers reload, which would fold the retained pages instead of retrying them.
        if (staging && group.openPages > 1) group.stale = false
        group.error = errorText(
          failCode(failure) === 'SESSION_SIDEBAR_CURSOR_STALE' ? new Error(INVALID_PAGE) : failure,
        )
      } finally {
        if (owned()) {
          group.loading = false
          group.pending = undefined
          delete group.appending
          changed()
        }
      }
    }
    const pending = schedule ? schedule(read) : Promise.resolve().then(read)
    group.pending = {
      done: pending,
      mergesTitleEdits: mode === 'reread' && group.replacementRevision !== undefined,
    }
    if (!schedule && (mode !== 'reread' || !loading)) changed()
    return pending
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
    for (const group of groups) group.refreshing = group.loaded && !group.stale
    loading = true
    error = undefined
    changed()
    const pending = Promise.resolve().then(async () => {
      try {
        const summary = await port.groups()
        if (connection !== epoch || mutation !== mutations) return
        const old = new Map(groups.map((group) => [group.groupId, group]))
        const reload = new Set<Group>()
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
          }
          // Retained multi-page rows keep their count and revision until their replacement commits.
          const retained = group.stale && group.items.length > PAGE_ROWS
          const total = retained ? group.total : item.total
          const revision = retained ? group.revision : item.revision
          group.replacementRevision =
            group.stale && group.loaded && (group.pageRevision !== item.revision || total !== item.total)
              ? item.revision
              : undefined
          delete group.initializationError
          Object.assign(group, item, { total, revision })
          // Revisions cover paging, not every metadata edit; focus/reconnect explicitly reread rows.
          if (
            group.opened &&
            group.ready &&
            (!group.pending || group.appending) &&
            (group.stale || !group.loaded || (readRows && group.refreshing))
          )
            reload.add(group)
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
              reload.add(first)
            }
          }
        }
        // Register pending reads before notifying observers so a patch can fence even a queued group.
        const waiting: (() => void)[] = []
        let scheduled = 0,
          next = 0
        const schedule: Schedule = (read) => {
          const turn =
            scheduled++ < MAX_REFRESH_GROUPS
              ? Promise.resolve()
              : new Promise<void>((start) => waiting.push(start))
          return turn.then(read).finally(() => {
            scheduled--
            if (next < waiting.length) waiting[next++]?.()
          })
        }
        const reads = Array.from(reload, (group) =>
          load(group, group.stale || group.openPages > 1 ? 'reread' : 'first', schedule),
        )
        changed()
        await Promise.all(reads)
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
        // A confirmed replacement merges the edit into its new order. Fence other pending replies.
        group.refreshing = false
        if (group.pending && !group.pending.mergesTitleEdits) {
          invalidate(group)
          group.stale = false
        }
        group.items = group.items.map((previous) => (previous.sessionId === row.sessionId ? row : previous))
      }
      changed()
    },
    async created(workspaceId: string) {
      touched = true
      // Refresh owns an open group even if the user closes it or a page fails during the read.
      if (groups.some((group) => group.groupId === workspaceId && group.opened)) return refresh()
      const connection = epoch
      await refresh()
      const group = groups.find((item) => item.groupId === workspaceId)
      if (connection !== epoch || !group || group.opened) return
      group.opened = true
      await load(group)
    },
    reset() {
      epoch++
      refreshing = undefined
      refreshRows = false
      loading = false
      for (const group of groups) {
        invalidate(group)
        delete group.replacementRevision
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
          delete group.replacementRevision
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
        if (error || group.error || pagesOf(group.items.length) >= pages) return
        await load(group, 'append')
      } else {
        if (refreshing) return refreshing
        if (group.retryAppend) await load(group, 'append')
        else await load(group, group.stale || group.openPages > 1 ? 'reread' : 'first')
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
          delete group.replacementRevision
          group.refreshing = false
          group.stale = true
        }
    },
  }
}
