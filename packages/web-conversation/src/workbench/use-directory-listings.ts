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
  const jobs = new Map<string, object>()
  const queued = new Set<string>()
  const results = new Map<string, Listing>()
  let batch: Batch | undefined
  let running = 0
  let scheduled = false

  function clear() {
    // workspaceList cannot abort: obsolete calls still occupy slots until they settle.
    batch = undefined
    jobs.clear()
    queued.clear()
    results.clear()
  }

  async function load(session: Session, path: string, job: object) {
    running++
    let listing: Listing
    try {
      listing = { result: await session.workspaceList(path) }
    } catch (cause) {
      listing = { error: appServerErrorMessage(cause, document.documentElement.lang) ?? '' }
    }
    running--
    if (jobs.get(path) === job) {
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
    if (!session) return
    for (const path of queued) {
      if (running >= MAX_LISTS) break
      queued.delete(path)
      const job = jobs.get(path)
      if (job) void load(session, path, job)
    }
  }

  function sync(next: Batch, expanded: readonly string[]) {
    if (batch !== next) clear()
    batch = next
    const wanted = new Set(expanded)
    for (const path of jobs.keys()) {
      if (wanted.has(path)) continue
      jobs.delete(path)
      queued.delete(path)
      results.delete(path)
    }
    for (const path of wanted) {
      if (jobs.has(path)) continue
      jobs.set(path, {})
      queued.add(path)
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

export function useDirectoryListings(authority: Authority, refresh: number, version: number | undefined) {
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
  useLayoutEffect(() => loader.sync(batch, tree.expanded), [loader, batch, tree.expanded])
  const state = useMemo(() => visible(tree, batch), [tree, batch])
  return { ...state, expanded: tree.expanded, setExpanded, retry: loader.retry }
}
