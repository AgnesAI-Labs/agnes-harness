import { META_KEY, type PageSessionMeta } from '@agnes/protocol'
import type { Client } from '@agnes/sdk/browser'
import type { NavigationHistory } from '@agnes/web-client'

type Row = PageSessionMeta['items'][number]
type PageMethods = Pick<NavigationHistory, 'ensurePage' | 'loadMore'>
type Continuation = { cursor: string; cursors: Set<string>; ids: Set<string> }
type InventoryPage = (params: { limit: number; cursor?: string }) => Promise<PageSessionMeta>
type InventoryCache = { rows: Row[]; continuation?: Continuation; loaded: boolean; error?: string }

/** Which sessions the sidebar lists: everything live, everything, or only the archived ones. */
export type SessionListMode = 'active' | 'all' | 'archived'

export type SessionInventoryView = Readonly<{
  mode: SessionListMode
  /** Compatibility field for hosts and plugins written against the old two-state filter. */
  filter: 'unarchived' | 'archived'
  /** The rows the current mode shows, in server order and unfiltered by any search. */
  rows: readonly Row[]
  /** Whether the current list has reached its last page. The grouped active path has its own projection. */
  loaded: boolean
  hasMore?: boolean
  status: 'idle' | 'loading' | 'error'
  /** What went wrong reading the list, in the server's own words. */
  error?: string
  restoring: readonly string[]
}>

export type SessionInventoryApi = Readonly<{
  list: InventoryPage
  listArchived?: InventoryPage
  restore(sessionId: string): Promise<unknown>
  /** Re-read the sidebar's own paged projection after a session changes group. */
  changed(): Promise<unknown>
  /** Surface a failed restore even while the inventory is hidden. */
  error?(failure: unknown): void
}>

type InventoryActions = Omit<SessionInventoryApi, 'list' | 'listArchived'>
type InventorySource = InventoryActions & Partial<Pick<SessionInventoryApi, 'list' | 'listArchived'>>

const MODE_KEY = 'agnes.sidebar.filter.v1'
const MODES: readonly SessionListMode[] = ['active', 'all', 'archived']

/**
 * The mode a host's snapshot is showing: its own `mode`, or the two-state filter an older host
 * still reports. Every reader derives the filter from this one function.
 */
export function currentMode(view: {
  filter: 'unarchived' | 'archived'
  mode?: SessionListMode | undefined
}): SessionListMode {
  return view.mode ?? (view.filter === 'archived' ? 'archived' : 'active')
}

/** Hosts that implement `setMode` can show the flat list and 「All conversations」; older ones cannot. */
export function supportsModes(history: { setMode?: unknown }): boolean {
  return typeof history.setMode === 'function'
}

export function supportsPaging(
  history: NavigationHistory,
): history is NavigationHistory & Required<PageMethods> {
  return typeof history.ensurePage === 'function' && typeof history.loadMore === 'function'
}

function readMode(defaultMode: SessionListMode): SessionListMode {
  try {
    const saved = localStorage.getItem(MODE_KEY)
    return MODES.find((mode) => mode === saved) ?? defaultMode
  } catch {
    // Private windows and disabled storage fall back to the default instead of failing.
    return defaultMode
  }
}

function saveMode(mode: SessionListMode): void {
  try {
    localStorage.setItem(MODE_KEY, mode)
  } catch {
    /* the in-memory choice keeps working */
  }
}

const shows = (mode: SessionListMode, row: Row): boolean =>
  mode === 'all' ? true : mode === 'archived' ? !!row.archived : !row.archived

/** Grouped active uses the host projection. Other views read the full inventory unless paging is enabled. */
export function createSessionInventory(initialMode?: SessionListMode, { paged = false } = {}) {
  let mode: SessionListMode = initialMode ?? readMode('active')
  let ordinary: InventoryCache = { rows: [], loaded: false }
  let archive: InventoryCache = { rows: [], loaded: false }
  let cache = ordinary
  let visible: Row[] = []
  let pending: { full: boolean; waiters: (() => void)[] } | undefined
  let restoring: string[] = []
  let epoch = 0
  let sourceEpoch = 0
  let api: InventorySource | undefined
  const listeners = new Set<() => void>()
  let view: SessionInventoryView = build()

  function build(): SessionInventoryView {
    return Object.freeze({
      mode,
      filter: mode === 'archived' ? ('archived' as const) : ('unarchived' as const),
      rows: visible,
      loaded: cache.loaded,
      ...(paged ? { hasMore: !!cache.continuation } : {}),
      status: pending ? 'loading' : cache.error !== undefined ? 'error' : 'idle',
      ...(cache.error !== undefined ? { error: cache.error } : {}),
      restoring,
    })
  }

  function publish(): void {
    view = build()
    for (const listener of listeners) listener()
  }

  function select(items: Row[]): Row[] {
    return mode === 'all' ? items : items.filter((row) => shows(mode, row))
  }

  function finishRead(): void {
    for (const resolve of pending?.waiters ?? []) resolve()
    pending = undefined
  }

  function cancelRead(): void {
    epoch += 1
    finishRead()
  }

  function clearInventory(): void {
    cancelRead()
    // Restores survive mode changes and read invalidations, but not a reset or source change.
    sourceEpoch += 1
    ordinary = { rows: [], loaded: false }
    archive = { rows: [], loaded: false }
    cache = ordinary
    visible = []
    restoring = []
  }

  async function read(kind: 'page' | 'full' | 'reload'): Promise<void> {
    const source = api
    if (!source?.list) return
    const target = cache
    const current = pending
    if (kind === 'reload') {
      finishRead()
      delete target.continuation
    } else if (current) {
      // Promote the same read rather than scheduling a continuation against a possibly different source.
      current.full ||= kind === 'full'
      return new Promise<void>((resolve) => current.waiters.push(resolve))
    }
    const list = (target === archive && source.listArchived) || source.list
    const version = ++epoch
    const request = { full: kind !== 'page', waiters: [] }
    pending = request
    delete target.error
    publish()
    if (version !== epoch) return

    const prefix = target.continuation
    const next: Row[] = []
    const ids = new Set<string>()
    const cursors = new Set<string>()
    let cursor = prefix?.cursor
    let scannedMode = mode
    try {
      for (;;) {
        const page = await list.call(source, { limit: 500, ...(cursor ? { cursor } : {}) })
        if (version !== epoch) return
        let matched = !request.full && scannedMode !== mode && next.some((row) => shows(mode, row))
        scannedMode = mode
        for (const row of page.items) {
          if (target === archive && !row.archived) continue
          if (paged) {
            if (prefix?.ids.has(row.sessionId) || ids.has(row.sessionId)) continue
            ids.add(row.sessionId)
            matched ||= shows(mode, row)
          }
          next.push(row)
        }
        cursor = page.next
        if (!cursor || prefix?.cursors.has(cursor) || cursors.has(cursor)) {
          cursor = undefined
          break
        }
        cursors.add(cursor)
        if (!request.full && matched) break
      }
    } catch (failure) {
      if (version !== epoch) return
      target.error = failure instanceof Error ? failure.message : String(failure)
    }

    if (target.error === undefined || (paged && kind !== 'reload' && cursors.size > 0)) {
      target.rows = prefix ? target.rows.concat(next) : next
      visible = prefix && mode !== 'all' ? visible.concat(select(next)) : select(target.rows)
      target.loaded = !cursor
      if (cursor && prefix) {
        prefix.cursor = cursor
        for (const id of ids) prefix.ids.add(id)
        for (const value of cursors) prefix.cursors.add(value)
      } else {
        if (cursor) target.continuation = { cursor, ids, cursors }
        else delete target.continuation
      }
    }
    finishRead()
    publish()
  }

  function needsPage(): boolean {
    return !cache.loaded && cache.error === undefined && (!cache.continuation || visible.length === 0)
  }

  function shouldAutoRead(): boolean {
    return mode !== 'active' && !pending && (paged ? needsPage() : !cache.loaded)
  }

  function cacheForMode(): InventoryCache {
    return mode === 'archived' && api?.listArchived ? archive : ordinary
  }

  function setMode(next: SessionListMode): void {
    if (next === mode) return
    const leavingArchiveRead = paged && mode === 'archived' && pending?.full
    mode = next
    saveMode(next)
    const target = cacheForMode()
    if (mode === 'active' || target !== cache || leavingArchiveRead) cancelRead()
    if (target === cache) delete target.error
    cache = target
    visible = select(cache.rows)
    const version = epoch
    publish()
    if (version === epoch && shouldAutoRead()) void read(paged ? 'page' : 'full')
  }

  function updateRow(id: string, update: (row: Row) => Row): void {
    let changed = false
    for (const target of [ordinary, archive]) {
      const index = target.rows.findIndex((entry) => entry.sessionId === id)
      const previous = target.rows[index]
      if (!previous) continue
      const row = update(previous)
      const rows = target.rows.slice()
      if (target === archive && !row.archived) rows.splice(index, 1)
      else rows[index] = row
      target.rows = rows
      changed = true
    }
    if (!changed) return
    visible = select(cache.rows)
    publish()
  }

  return {
    bind(next: InventorySource | undefined): void {
      const replacing = api !== undefined && api !== next
      if (replacing) clearInventory()
      api = next
      cache = cacheForMode()
      // A remembered non-default mode needs its list before the first render shows anything.
      if (next?.list && shouldAutoRead()) void read(paged ? 'page' : 'full')
      else if (replacing) publish()
    },
    getSnapshot: (): SessionInventoryView => view,
    subscribe(listener: () => void): () => void {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    ...(paged
      ? {
          async ensurePage(): Promise<void> {
            if (pending || needsPage()) await read('page')
          },
          async loadMore(): Promise<void> {
            if (pending || (cache.continuation && cache.error === undefined)) await read('page')
          },
          async retryPage(): Promise<void> {
            if (cache.error !== undefined) await read(cache.loaded ? 'reload' : 'page')
          },
          cancelPageRead(): void {
            const reading = !!pending
            cancelRead()
            if (reading) publish()
          },
        }
      : {}),
    async ensureLoaded(): Promise<void> {
      if (cache.loaded || (!paged && pending) || cache.error !== undefined) return
      await read('full')
    },
    reload: () => read('reload'),
    setMode,
    /** The old two-state entry point; kept for hosts and plugins that still call it. */
    show(filter: 'unarchived' | 'archived'): void {
      setMode(filter === 'archived' ? 'archived' : 'active')
    },
    /** Mark the cached list stale; whoever is showing it reads again. */
    invalidate(): void {
      const hasPage = ({ loaded, continuation, error }: InventoryCache) =>
        loaded || continuation || (paged && error !== undefined)
      if (!pending && !hasPage(ordinary) && !hasPage(archive)) return
      cancelRead()
      for (const target of [ordinary, archive]) {
        target.loaded = false
        delete target.continuation
        if (paged) delete target.error
      }
      publish()
    },
    /** Update a title in each loaded inventory without depending on the grouped sidebar. */
    rename(id: string, title: string): void {
      updateRow(id, (row) => ({ ...row, title, titleSource: 'user' }))
    },
    /** Replace one row after a single-row change. */
    patch(row: Row): void {
      updateRow(row.sessionId, () => row)
    },
    async restore(sessionId: string): Promise<void> {
      if (!api || restoring.includes(sessionId)) return
      const source = api
      const version = sourceEpoch
      restoring = [...restoring, sessionId]
      publish()
      if (version !== sourceEpoch) return
      try {
        await source.restore(sessionId)
        if (version !== sourceEpoch) return
        // A read begun before the restore may still carry the row as archived.
        cancelRead()
        ordinary.rows = ordinary.rows.map((row) =>
          row.sessionId === sessionId ? { ...row, archived: false } : row,
        )
        archive.rows = archive.rows.filter((row) => row.sessionId !== sessionId)
        archive.loaded = false
        delete archive.continuation
        delete archive.error
        delete ordinary.error
        visible = select(cache.rows)
        publish()
        if (version === sourceEpoch) await source.changed()
      } catch (failure) {
        // The failure belongs to the row's own action: the row stays and the app notice says why.
        if (version === sourceEpoch) source.error?.(failure)
      } finally {
        if (version === sourceEpoch) {
          restoring = restoring.filter((id) => id !== sessionId)
          publish()
        }
      }
    },
    /** Test cleanup: default mode, no cache, and no stored choice. */
    reset(): void {
      clearInventory()
      mode = 'active'
      try {
        localStorage.removeItem(MODE_KEY)
      } catch {
        /* nothing stored to remove */
      }
      publish()
    },
  }
}

/** One per page: the heading, the view menu and the list all read the same filter and rows. */
export const sessionInventory = createSessionInventory(undefined, { paged: true })

/** Give each negotiated transport its own inventory, including the first handshake. */
export function bindSessionInventory(
  client: Pick<Client, 'on' | 'connectionState' | 'initialize'> & {
    session: Pick<Client['session'], 'list'>
  },
  actions: InventoryActions,
  inventory: Pick<typeof sessionInventory, 'bind'> = sessionInventory,
): () => void {
  let generation = 0
  async function bindConnection(): Promise<void> {
    const version = ++generation
    if (client.connectionState !== 'connected') {
      inventory.bind(actions)
      return
    }
    try {
      const { capabilities } = await client.initialize()
      if (version !== generation) return
      const meta = capabilities._meta as { [META_KEY]?: { sessionArchivedList?: unknown } } | undefined
      inventory.bind({
        ...actions,
        list: (params) => client.session.list(params),
        ...(meta?.[META_KEY]?.sessionArchivedList === true
          ? { listArchived: (params) => client.session.list({ ...params, q: { archivedOnly: true } }) }
          : {}),
      })
    } catch (failure) {
      if (version === generation) actions.error?.(failure)
    }
  }
  const stop = client.on('connectionStateChanged', () => void bindConnection())
  void bindConnection()
  return () => {
    stop()
    generation++
    inventory.bind(undefined)
  }
}
