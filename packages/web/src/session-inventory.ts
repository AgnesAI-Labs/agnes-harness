import type { PageSessionMeta } from '@agnes/protocol'
import type { NavigationHistory } from '@agnes/web-client'

type Row = PageSessionMeta['items'][number]
type PageMethods = Pick<NavigationHistory, 'ensurePage' | 'loadMore'>
type Continuation = { cursor: string; cursors: Set<string>; ids: Set<string> }

/** Which sessions the sidebar lists: everything live, everything, or only the archived ones. */
export type SessionListMode = 'active' | 'all' | 'archived'

export type SessionInventoryView = Readonly<{
  mode: SessionListMode
  /** Compatibility field for hosts and plugins written against the old two-state filter. */
  filter: 'unarchived' | 'archived'
  /** The rows the current mode shows, in server order and unfiltered by any search. */
  rows: readonly Row[]
  /** Whether the whole session list has been read at least once. The default path never reads it. */
  loaded: boolean
  hasMore?: boolean
  status: 'idle' | 'loading' | 'error'
  /** What went wrong reading the list, in the server's own words. */
  error?: string
  restoring: readonly string[]
}>

export type SessionInventoryApi = Readonly<{
  list(params: { limit: number; cursor?: string }): Promise<{ items: Row[]; next?: string }>
  restore(sessionId: string): Promise<unknown>
  /** Re-read the sidebar's own paged projection after a session changes group. */
  changed(): Promise<unknown>
  /** Surface a failed restore even while the inventory is hidden. */
  error?(failure: unknown): void
}>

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
  let rows: Row[] = []
  let visible: Row[] = []
  let continuation: Continuation | undefined
  let loaded = false
  let pending: { full: boolean; waiters: (() => void)[] } | undefined
  let error: string | undefined
  let restoring: string[] = []
  let epoch = 0
  let sourceEpoch = 0
  let api: SessionInventoryApi | undefined
  const listeners = new Set<() => void>()
  let view: SessionInventoryView = build()

  function build(): SessionInventoryView {
    return Object.freeze({
      mode,
      filter: mode === 'archived' ? ('archived' as const) : ('unarchived' as const),
      rows: visible,
      loaded,
      ...(paged ? { hasMore: !!continuation } : {}),
      status: pending ? 'loading' : error !== undefined ? 'error' : 'idle',
      ...(error !== undefined ? { error } : {}),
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
    rows = []
    visible = []
    continuation = undefined
    loaded = false
    error = undefined
    restoring = []
  }

  async function read(kind: 'page' | 'full' | 'reload'): Promise<void> {
    if (!api) return
    const current = pending
    if (kind === 'reload') {
      finishRead()
      continuation = undefined
    } else if (current) {
      // Promote the same read rather than scheduling a continuation against a possibly different source.
      current.full ||= kind === 'full'
      return new Promise<void>((resolve) => current.waiters.push(resolve))
    }
    const source = api
    const version = ++epoch
    const request = { full: kind !== 'page', waiters: [] }
    pending = request
    error = undefined
    publish()
    if (version !== epoch) return

    const prefix = continuation
    const next: Row[] = []
    const ids = new Set<string>()
    const cursors = new Set<string>()
    let cursor = prefix?.cursor
    let scannedMode = mode
    try {
      for (;;) {
        const page = await source.list({ limit: 500, ...(cursor ? { cursor } : {}) })
        if (version !== epoch) return
        let matched = !request.full && scannedMode !== mode && next.some((row) => shows(mode, row))
        scannedMode = mode
        for (const row of page.items) {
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
      error = failure instanceof Error ? failure.message : String(failure)
    }

    if (error === undefined || (paged && kind !== 'reload' && cursors.size > 0)) {
      rows = prefix ? rows.concat(next) : next
      visible = prefix && mode !== 'all' ? visible.concat(select(next)) : select(rows)
      loaded = !cursor
      if (cursor && prefix) {
        prefix.cursor = cursor
        for (const id of ids) prefix.ids.add(id)
        for (const value of cursors) prefix.cursors.add(value)
      } else {
        continuation = cursor ? { cursor, ids, cursors } : undefined
      }
    }
    finishRead()
    publish()
  }

  function needsPage(): boolean {
    return !loaded && error === undefined && (!continuation || visible.length === 0)
  }

  function shouldAutoRead(): boolean {
    return mode !== 'active' && !pending && (paged ? needsPage() : !loaded)
  }

  function setMode(next: SessionListMode): void {
    if (next === mode) return
    mode = next
    saveMode(next)
    if (mode === 'active') cancelRead()
    // A read error belongs to the list that was showing; the next one starts clean.
    error = undefined
    visible = select(rows)
    const version = epoch
    publish()
    if (version === epoch && shouldAutoRead()) void read(paged ? 'page' : 'full')
  }

  return {
    bind(next: SessionInventoryApi): void {
      const replacing = api !== undefined && api !== next
      if (replacing) clearInventory()
      api = next
      // A remembered non-default mode needs its list before the first render shows anything.
      if (shouldAutoRead()) void read(paged ? 'page' : 'full')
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
            if (pending || (continuation && error === undefined)) await read('page')
          },
          async retryPage(): Promise<void> {
            if (error !== undefined) await read(loaded ? 'reload' : 'page')
          },
          cancelPageRead(): void {
            const reading = !!pending
            cancelRead()
            if (reading) publish()
          },
        }
      : {}),
    async ensureLoaded(): Promise<void> {
      if (loaded || (!paged && pending) || error !== undefined) return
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
      if (!loaded && !pending && !continuation && !(paged && error !== undefined)) return
      cancelRead()
      loaded = false
      continuation = undefined
      if (paged) error = undefined
      publish()
    },
    /** Replace one row after a rename or another single-row change. */
    patch(row: Row): void {
      if (!rows.some((entry) => entry.sessionId === row.sessionId)) return
      rows = rows.map((entry) => (entry.sessionId === row.sessionId ? row : entry))
      visible = select(rows)
      publish()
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
        rows = rows.map((row) => (row.sessionId === sessionId ? { ...row, archived: false } : row))
        visible = select(rows)
        error = undefined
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
