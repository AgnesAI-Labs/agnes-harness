import type { SessionWorkspaceListResult } from '@agnes/protocol'
import type { Session } from '@agnes/sdk/browser'
import { appServerErrorMessage } from '@agnes/web-ui'
import { type SetStateAction, useCallback, useLayoutEffect, useMemo, useState } from 'react'

type Authority = { session: Session | undefined; root: string | undefined }
type Batch = { authority: Authority; refresh: number; version: number | undefined }
type Listing = { result: SessionWorkspaceListResult } | { error: string }
type Tree = { expanded: string[]; batch?: Batch; results: Map<string, Listing> }
const MAX_LISTS = 4

function createLoader(publish: (batch: Batch, results: Map<string, Listing>) => void) {
  const pending = new Map<string, AbortController>()
  const queued = new Set<string>()
  const results = new Map<string, Listing>()
  let batch: Batch | undefined
  let enabled = false
  let running = 0
  let scheduled = false

  function clear() {
    batch = undefined
    for (const controller of pending.values()) controller.abort()
    pending.clear()
    queued.clear()
    results.clear()
  }

  async function load(session: Session, path: string, controller: AbortController) {
    const { signal } = controller
    running++
    let listing: Listing | undefined
    try {
      listing = { result: await session.workspaceList(path, { signal }) }
    } catch (cause) {
      if (!signal.aborted)
        listing = { error: appServerErrorMessage(cause, document.documentElement.lang) ?? '' }
    }
    // A legacy server keeps its slot until the sent RPC settles, including after cancellation.
    running--
    if (listing && pending.get(path) === controller) {
      pending.delete(path)
      results.set(path, listing)
      if (!scheduled) {
        scheduled = true
        queueMicrotask(() => {
          scheduled = false
          if (batch && results.size) publish(batch, new Map(results))
        })
      }
    }
    pump()
  }

  function pump() {
    const session = batch?.authority.session
    if (!session || !enabled) return
    for (const path of queued) {
      if (running >= MAX_LISTS) break
      queued.delete(path)
      const controller = new AbortController()
      pending.set(path, controller)
      void load(session, path, controller)
    }
  }

  function sync(next: Batch, expanded: readonly string[], visible: boolean) {
    if (batch !== next) clear()
    batch = next
    enabled = visible
    const wanted = new Set(expanded)
    for (const [path, controller] of pending) {
      if (visible && wanted.has(path)) continue
      pending.delete(path)
      controller.abort()
    }
    for (const path of results.keys()) {
      if (!wanted.has(path)) results.delete(path)
    }
    queued.clear()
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
  let loading = false
  let error: string | undefined
  for (const path of tree.expanded) {
    const listing = tree.batch === batch && tree.results.get(path)
    if (!listing) loading = true
    else if ('error' in listing) error ??= listing.error
    else {
      const parent = path.substring(0, path.lastIndexOf('/'))
      if (!path || directories[parent]) directories[path] = listing.result
    }
  }
  return { directories, loading, error }
}

export function useDirectoryListings(
  authority: Authority,
  refresh: number,
  version: number | undefined,
  panelVisible: boolean,
) {
  const batch = useMemo(() => ({ authority, refresh, version }), [authority, refresh, version])
  const [tree, setTree] = useState<Tree>(() => ({ expanded: [''], results: new Map() }))
  const [loader] = useState(() =>
    createLoader((batch, results) => {
      setTree((previous) => ({ ...previous, batch, results }))
    }),
  )
  const setExpanded = useCallback((next: SetStateAction<string[]>) => {
    setTree((previous) => {
      const expanded = typeof next === 'function' ? next(previous.expanded) : next
      if (previous.expanded.every((path, index) => expanded[index] === path)) {
        return expanded.length === previous.expanded.length ? previous : { ...previous, expanded }
      }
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
