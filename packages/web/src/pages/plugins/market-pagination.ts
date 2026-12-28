import { startTransition, useEffect, useRef, useState } from 'react'
import type { PluginView } from './admin-view.js'

const BATCH_SIZE = 6
const SCROLL_BATCH_SIZE = 6
const INITIAL_RAMP_STEP = 1

function hasNativeRaf(): boolean {
  return (
    typeof requestAnimationFrame === 'function' &&
    typeof document !== 'undefined' &&
    typeof navigator === 'object' &&
    !/jsdom|HappyDOM/i.test(navigator.userAgent) &&
    document.visibilityState !== 'hidden' &&
    /\[native code\]/.test(Function.prototype.toString.call(requestAnimationFrame))
  )
}

export function useMarketPagination(view: PluginView, listKey: string, length: number) {
  const tail = useRef<HTMLDivElement>(null)
  const latestView = useRef(view)
  latestView.current = view
  const initialCount = hasNativeRaf() ? 0 : BATCH_SIZE
  const [display, setDisplay] = useState({ key: listKey, count: initialCount, target: BATCH_SIZE })
  const count = display.key === listKey ? display.count : initialCount
  const target = display.key === listKey ? display.target : BATCH_SIZE
  if (display.key !== listKey) setDisplay({ key: listKey, count: initialCount, target: BATCH_SIZE })
  // The controller keeps one list; until it has switched to the catalog there is nothing to show.
  const moreEntries = count < length
  const { loading, error, nextCursor } = view.state
  const cursor = nextCursor && !loading && !error && view.can('packages.read') ? nextCursor : null
  const hasMore = moreEntries || !!cursor
  const rampPending = count < Math.min(target, length)
  useEffect(() => {
    if (!rampPending) return
    const nextCount = hasNativeRaf() ? Math.min(target, count + INITIAL_RAMP_STEP) : target
    if (!hasNativeRaf()) {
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
      const nextCount = hasNativeRaf() ? Math.min(nextTarget, count + INITIAL_RAMP_STEP) : nextTarget
      startTransition(() => setDisplay({ key: listKey, count: nextCount, target: nextTarget }))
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
