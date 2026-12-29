import { canUseVisibleAnimationFrame } from '@agnes/web-ui'
import { startTransition, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { PluginView } from './admin-view.js'

const BATCH_SIZE = 6
const SCROLL_BATCH_SIZE = 6
const INITIAL_RAMP_STEP = 1

export function useMarketPagination(view: PluginView, listKey: string, length: number) {
  const tail = useRef<HTMLDivElement>(null)
  const latestView = useRef(view)
  latestView.current = view
  const initialCount = canUseVisibleAnimationFrame() ? 0 : BATCH_SIZE
  const [display, setDisplay] = useState({ key: listKey, count: initialCount, target: BATCH_SIZE })
  const count = display.key === listKey ? display.count : initialCount
  const target = display.key === listKey ? display.target : BATCH_SIZE
  useLayoutEffect(() => {
    // Queue the reset between updates from the old list and the new list's first frame.
    setDisplay((current) =>
      current.key === listKey ? current : { key: listKey, count: initialCount, target: BATCH_SIZE },
    )
  }, [initialCount, listKey])
  // The controller keeps one list; until it has switched to the catalog there is nothing to show.
  const moreEntries = count < length
  const { loading, error, nextCursor } = view.state
  const cursor = nextCursor && !loading && !error && view.can('packages.read') ? nextCursor : null
  const hasMore = moreEntries || !!cursor
  const rampPending = count < Math.min(target, length)
  useEffect(() => {
    if (!rampPending) return
    const nextCount = canUseVisibleAnimationFrame() ? Math.min(target, count + INITIAL_RAMP_STEP) : target
    if (!canUseVisibleAnimationFrame()) {
      setDisplay((current) => (current.key === listKey ? { ...current, count: nextCount } : current))
      return
    }
    const frame = requestAnimationFrame(() => {
      setDisplay((current) => (current.key === listKey ? { ...current, count: nextCount } : current))
    })
    return () => cancelAnimationFrame(frame)
  }, [count, listKey, rampPending, target])
  useEffect(() => {
    const targetNode = tail.current
    if (rampPending || !hasMore || !targetNode || typeof IntersectionObserver !== 'function') return
    let active = true
    // Rearm after each batch or cursor change so a short page can fill the pane.
    const onApproach: IntersectionObserverCallback = (entries) => {
      const view = latestView.current
      if (
        !active ||
        targetNode.closest('[hidden]') ||
        view.tab !== 'discover' ||
        !entries.some((entry) => entry.isIntersecting)
      )
        return
      if (!moreEntries) {
        // The live controller can start a read before its new state reaches this effect.
        const { loading, error, nextCursor } = view.state
        if (!cursor || loading || error || nextCursor !== cursor) return
      }
      active = false
      const nextTarget = target + SCROLL_BATCH_SIZE
      const nextCount = canUseVisibleAnimationFrame()
        ? Math.min(nextTarget, count + INITIAL_RAMP_STEP)
        : nextTarget
      startTransition(() => {
        setDisplay((current) =>
          current.key === listKey ? { ...current, count: nextCount, target: nextTarget } : current,
        )
      })
      if (!moreEntries && cursor) void view.loadCatalog(cursor)
    }
    const observer = new IntersectionObserver(onApproach, {
      root: targetNode.closest('#home-page'),
      rootMargin: '0px 0px 240px',
    })
    // Let the first visible rows paint before filling below the viewport.
    const frame = requestAnimationFrame(() => observer.observe(targetNode))
    return () => {
      active = false
      cancelAnimationFrame(frame)
      observer.disconnect()
    }
  }, [count, cursor, hasMore, listKey, moreEntries, rampPending, target])
  return { count, tail, hasMore }
}
