import { useLayoutEffect, useRef } from 'react'
import type { PluginTab } from './route.js'

/** Keep each tab's position in the shared scrollport, including the first lazy panel mount. */
export function usePluginTabScroll(tab: PluginTab, actionsHost: HTMLElement | null) {
  const positions = useRef(new Map<PluginTab, number>())
  const capture = useRef<() => void>(() => {})
  const panelMounted = useRef<() => void>(() => {})
  useLayoutEffect(() => {
    const previous = history.scrollRestoration
    // The browser can restore an older scroll value before popstate. The tab owns that value here.
    history.scrollRestoration = 'manual'
    return () => {
      history.scrollRestoration = previous
    }
  }, [])
  useLayoutEffect(() => {
    const scroller = actionsHost?.closest<HTMLElement>('#home-page')
    if (!scroller) return
    const activePanel = () => scroller.querySelector<HTMLElement>(`[data-plugin-tab="${tab}"]:not([hidden])`)
    const saved = positions.current.get(tab)
    const desired = saved ?? 0
    let restoring = desired > 0
    let observed: HTMLElement | null = null
    let frame = 0
    const restore = () => {
      if (!restoring) return
      const active = activePanel()
      if (!active) return
      if (observed !== active) {
        observer?.disconnect()
        observer?.observe(active)
        observed = active
      }
      scroller.scrollTop = desired
      if (Math.abs(scroller.scrollTop - desired) <= 2) restoring = false
    }
    const schedule = () => {
      if (!restoring) return
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(restore)
    }
    const remember = () => {
      if (!restoring && activePanel()) positions.current.set(tab, scroller.scrollTop)
    }
    const interrupt = () => {
      if (!restoring) return
      restoring = false
      cancelAnimationFrame(frame)
    }
    if (!restoring) scroller.scrollTop = 0
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(schedule)
    panelMounted.current = schedule
    // Always track live scroll and pre-switch captures regardless of Navigation API support so
    // tab switches and history traversal preserve each tab's position in every browser.
    const navigation = (window as Window & { navigation?: EventTarget }).navigation
    const historyEvents = navigation ?? window
    const historyEvent = navigation ? 'navigate' : 'popstate'
    historyEvents.addEventListener(historyEvent, remember, true)
    capture.current = remember
    scroller.addEventListener('scroll', remember, { passive: true })
    scroller.addEventListener('wheel', interrupt, { passive: true })
    scroller.addEventListener('touchstart', interrupt, { passive: true })
    scroller.addEventListener('pointerdown', interrupt, { passive: true })
    scroller.addEventListener('keydown', interrupt)
    // Apply the incoming offset before paint, then retry if its lazy content is still too short.
    restore()
    return () => {
      observer?.disconnect()
      cancelAnimationFrame(frame)
      historyEvents.removeEventListener(historyEvent, remember, true)
      scroller.removeEventListener('scroll', remember)
      scroller.removeEventListener('wheel', interrupt)
      scroller.removeEventListener('touchstart', interrupt)
      scroller.removeEventListener('pointerdown', interrupt)
      scroller.removeEventListener('keydown', interrupt)
      capture.current = () => {}
      panelMounted.current = () => {}
    }
  }, [actionsHost, tab])
  return { capture, panelMounted }
}
