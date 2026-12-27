import { rpcError, type SessionWorkspaceListResult, validateMethod } from '@agnes/protocol'
import type { Session } from '@agnes/sdk/browser'
import { appServerErrorMessage } from '@agnes/web-ui'
import {
  type SetStateAction,
  useCallback,
  useLayoutEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from 'react'
import { type FileReadScope, fileReadScope } from './file-read-scope.js'

type Authority = { session: Session | undefined; root: string | undefined }
type Batch = {
  authority: Authority
  refresh: number
  version: number | undefined
  source: FileReadScope
  scope: ReturnType<FileReadScope['snapshot']>
}
type Listing = { result: SessionWorkspaceListResult } | { error: string }
type Tree = { expanded: string[]; batch?: Batch; results: ReadonlyMap<string, Listing> }
type Flight = { path: string; controller: AbortController; signal: AbortSignal }

const MAX_LISTS = 4
const listBatchMethod = '_agnes/v1/session.workspace.listBatch'
const noSnapshot = () => undefined

// A remounted panel shares the slots still draining from its previous instance.
let running = 0
const waiting = new Set<() => void>()

function release(count: number) {
  running -= count
  for (const pump of [...waiting]) pump()
}

function listingError(cause: unknown): Listing {
  return { error: appServerErrorMessage(cause, document.documentElement.lang) ?? '' }
}

function lostAuthority(cause: unknown) {
  const code = (cause as { data?: { code?: unknown } } | null | undefined)?.data?.code
  return code === 'CAPABILITY_DENIED' || code === 'SESSION_NOT_FOUND' || code === 'WORKSPACE_PATH_DENIED'
}

function canonicalPath(sessionId: string, path: string) {
  return validateMethod(listBatchMethod, 'params', { sessionId, items: [{ path, requestId: 'path' }] }).ok
}

function directoryVisibility(results: ReadonlyMap<string, Listing>) {
  type Visibility = 'visible' | 'unchecked' | 'hidden'
  const known = new Map<string, Visibility>([['', 'visible']])
  const children = new Map<string, Set<string>>()
  function visibility(path: string): Visibility {
    const existing = known.get(path)
    if (existing) return existing
    const slash = path.lastIndexOf('/')
    const parent = slash < 0 ? '' : path.slice(0, slash)
    const ancestor = visibility(parent)
    const listing = results.get(parent)
    let state: Visibility = 'unchecked'
    if (ancestor === 'hidden' || (listing && 'error' in listing)) {
      state = 'hidden'
    } else if (listing) {
      let names = children.get(parent)
      if (!names) {
        names = new Set(
          listing.result.entries.filter(({ kind }) => kind === 'directory').map(({ name }) => name),
        )
        children.set(parent, names)
      }
      // A truncated reply also cannot establish visibility for an omitted name.
      state = names.has(path.slice(slash + 1)) ? ancestor : 'hidden'
    }
    known.set(path, state)
    return state
  }
  return visibility
}

function createLoader(publish: (batch: Batch, results: ReadonlyMap<string, Listing>) => void) {
  const pending = new Map<string, AbortController>()
  const queued = new Set<string>()
  const refreshPaths = new Set<string>()
  const results = new Map<string, Listing>()
  let wanted = new Set<string>()
  let batch: Batch | undefined
  let enabled = false
  let legacy = false
  let firstGroupSlots = 0
  let scheduled = false

  function clear() {
    batch = undefined
    waiting.delete(pump)
    for (const controller of pending.values()) controller.abort()
    pending.clear()
    queued.clear()
    refreshPaths.clear()
    results.clear()
    wanted.clear()
    legacy = false
    firstGroupSlots = 0
  }

  function discard(path: string) {
    const controller = pending.get(path)
    pending.delete(path)
    controller?.abort()
    queued.delete(path)
    refreshPaths.delete(path)
    results.delete(path)
  }

  function prune() {
    const visible = directoryVisibility(results)
    let changed = false
    for (const path of wanted) {
      if (visible(path) !== 'hidden') continue
      discard(path)
      wanted.delete(path)
      changed = true
    }
    return changed
  }

  function schedulePublish() {
    if (scheduled) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      if (batch && bindingCurrent(batch)) publish(batch, new Map(results))
    })
  }

  function isLive(flight: Flight) {
    return !flight.signal.aborted && pending.get(flight.path) === flight.controller
  }

  function bindingCurrent(current: Batch) {
    return batch === current && current.source.snapshot() === current.scope
  }

  function finish(flight: Flight, listing: Listing) {
    if (!isLive(flight)) return
    pending.delete(flight.path)
    results.set(flight.path, listing)
    prune()
    schedulePublish()
  }

  async function loadSingle(session: Session, flight: Flight) {
    try {
      if (!isLive(flight)) return
      const result = await session.workspaceList(flight.path, { signal: flight.signal })
      finish(flight, result.path === flight.path ? { result } : { error: '' })
    } catch (cause) {
      finish(flight, listingError(cause))
    } finally {
      // An already-dispatched legacy RPC keeps its slot until it settles.
      release(1)
    }
  }

  async function loadGroup(
    current: Batch,
    session: Session,
    read: NonNullable<FileReadScope['listBatch']>,
    scope: symbol,
    flights: Flight[],
  ) {
    let fallingBack = false
    try {
      const outcome = await read(scope, flights)
      if (!bindingCurrent(current)) return
      if (!outcome.supported) {
        legacy = true
        fallingBack = true
        for (const flight of flights) void loadSingle(session, flight)
        return
      }
      for (const item of outcome.items) {
        const flight = flights[item.index]
        if (!flight) continue
        finish(
          flight,
          'result' in item
            ? { result: item.result }
            : listingError(rpcError('SEMANTIC_REJECTED', { code: item.error })),
        )
      }
    } catch (cause) {
      if (!bindingCurrent(current)) return
      const listing = listingError(cause)
      if (lostAuthority(cause) && flights.some(isLive)) {
        for (const path of wanted) discard(path)
        results.set('', listing)
        prune()
        schedulePublish()
      } else {
        for (const flight of flights) finish(flight, listing)
      }
    } finally {
      if (!fallingBack) release(flights.length)
    }
  }

  function pump() {
    waiting.delete(pump)
    const current = batch
    const session = current?.authority.session
    if (!current || !enabled || !session || current.scope === null || !bindingCurrent(current)) return
    const scope = current.scope
    const read = scope === undefined || legacy ? undefined : current.source.listBatch
    while (queued.size && running < MAX_LISTS) {
      const slots = MAX_LISTS - running
      const paths = [...queued]
      let next = paths.slice(0, slots)
      if (queued.has('')) {
        // A slow expanded folder cannot delay the first tree rows.
        next = ['']
        firstGroupSlots = MAX_LISTS - 1
      } else if (read && firstGroupSlots > 0) {
        next = paths.slice(0, Math.min(slots, firstGroupSlots))
        firstGroupSlots -= next.length
      } else if (read && Math.min(MAX_LISTS, paths.filter((path) => refreshPaths.has(path)).length) > slots) {
        // The rest of this refresh already has work for a full group. New expansions can use spare slots.
        next = paths.filter((path) => !refreshPaths.has(path)).slice(0, slots)
        if (!next.length) break
      }
      const flights: Flight[] = []
      for (const path of next) {
        if (!queued.delete(path)) continue
        refreshPaths.delete(path)
        if (read && scope !== undefined && !canonicalPath(session.id, path)) {
          results.set(path, { error: '' })
          prune()
          schedulePublish()
          continue
        }
        const controller = new AbortController()
        pending.set(path, controller)
        flights.push({ path, controller, signal: controller.signal })
      }
      if (!flights.length) continue
      running += flights.length
      if (read && scope !== undefined) void loadGroup(current, session, read, scope, flights)
      else for (const flight of flights) void loadSingle(session, flight)
    }
    if (queued.size) waiting.add(pump)
    else firstGroupSlots = 0
  }

  function sync(next: Batch, expanded: readonly string[], visible: boolean) {
    const newBatch = batch !== next
    if (newBatch) clear()
    if (newBatch || (!enabled && !results.size)) {
      for (const path of expanded) refreshPaths.add(path)
    }
    batch = next
    enabled = visible
    wanted = new Set(expanded)
    for (const path of refreshPaths) {
      if (!wanted.has(path)) refreshPaths.delete(path)
    }
    for (const path of pending.keys()) {
      if (visible && wanted.has(path)) continue
      pending.get(path)?.abort()
      pending.delete(path)
    }
    for (const path of results.keys()) {
      if (!wanted.has(path)) results.delete(path)
    }
    queued.clear()
    if (prune()) schedulePublish()
    if (visible) {
      for (const path of wanted) {
        if (!pending.has(path) && !results.has(path)) queued.add(path)
      }
    }
    pump()
  }

  function retry() {
    for (const [path, listing] of results) {
      if (!('error' in listing)) continue
      results.delete(path)
      queued.add(path)
    }
    if (batch) publish(batch, new Map(results))
    pump()
  }

  return { sync, retry, clear }
}

function visible(tree: Tree, batch: Batch) {
  const directories: Record<string, SessionWorkspaceListResult> = Object.create(null)
  const results = tree.batch === batch ? tree.results : new Map<string, Listing>()
  const visibility = directoryVisibility(results)
  let loading = false
  let error: string | undefined
  for (const path of tree.expanded) {
    const state = visibility(path)
    if (state === 'hidden') continue
    const listing = results.get(path)
    if (!listing) loading = true
    else if (state === 'visible') {
      if ('error' in listing) error ??= listing.error
      else directories[path] = listing.result
    }
  }
  return { directories, loading: batch.scope !== null && loading, error }
}

export function useDirectoryListings(
  authority: Authority,
  refresh: number,
  version: number | undefined,
  panelVisible: boolean,
) {
  const [tree, setTree] = useState<Tree>(() => ({ expanded: [''], results: new Map() }))
  const [loader] = useState(() =>
    createLoader((batch, results) => {
      const visibility = directoryVisibility(results)
      setTree((previous) => ({
        ...previous,
        expanded: previous.expanded.some((path) => visibility(path) === 'hidden')
          ? previous.expanded.filter((path) => visibility(path) !== 'hidden')
          : previous.expanded,
        batch,
        results,
      }))
    }),
  )
  const source = useMemo(() => fileReadScope(authority.session), [authority.session])
  const subscribe = useCallback(
    (changed: () => void) =>
      source.subscribe(() => {
        loader.clear()
        changed()
      }),
    [loader, source],
  )
  const scope = useSyncExternalStore(subscribe, source.snapshot, noSnapshot)
  const batch = useMemo(
    () => ({ authority, refresh, version, source, scope }),
    [authority, refresh, version, source, scope],
  )
  const setExpanded = useCallback((next: SetStateAction<string[]>) => {
    setTree((previous) => {
      const expanded = typeof next === 'function' ? next(previous.expanded) : next
      if (
        expanded.length === previous.expanded.length &&
        previous.expanded.every((path, index) => expanded[index] === path)
      )
        return previous
      const wanted = new Set(expanded)
      const results = new Map([...previous.results].filter(([path]) => wanted.has(path)))
      return { ...previous, expanded, results }
    })
  }, [])
  useLayoutEffect(() => loader.clear, [loader])
  useLayoutEffect(
    () => loader.sync(batch, tree.expanded, panelVisible),
    [loader, batch, tree.expanded, panelVisible],
  )
  const state = useMemo(() => visible(tree, batch), [tree, batch])
  return { ...state, expanded: tree.expanded, setExpanded, retry: loader.retry }
}
