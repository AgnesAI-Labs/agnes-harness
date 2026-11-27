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
    const desired = positions.current.get(tab) ?? 0
    let restoring = true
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
      if (scroller.scrollTop === desired) restoring = false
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
      if (!restoring || !activePanel()) return
      restoring = false
    }
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(schedule)
    panelMounted.current = schedule
    // When supported, navigation fires before the browser changes the history entry.
    const navigation = (window as Window & { navigation?: EventTarget }).navigation
    const historyEvents = navigation ?? window
    const historyEvent = navigation ? 'navigate' : 'popstate'
    historyEvents.addEventListener(historyEvent, remember, true)
    // A pre-navigation event can capture the final offset directly. Older browsers need the
    // continuous snapshot because popstate arrives after the history entry has already moved.
    if (!navigation) {
      capture.current = remember
      scroller.addEventListener('scroll', remember, { passive: true })
    }
    scroller.addEventListener('wheel', interrupt, { passive: true })
    scroller.addEventListener('touchstart', interrupt, { passive: true })
    scroller.addEventListener('keydown', interrupt)
    schedule()
    return () => {
      observer?.disconnect()
      cancelAnimationFrame(frame)
      historyEvents.removeEventListener(historyEvent, remember, true)
      scroller.removeEventListener('scroll', remember)
      scroller.removeEventListener('wheel', interrupt)
      scroller.removeEventListener('touchstart', interrupt)
      scroller.removeEventListener('keydown', interrupt)
      capture.current = () => {}
      panelMounted.current = () => {}
    }
  }, [actionsHost, tab])
  return { capture, panelMounted }
}
