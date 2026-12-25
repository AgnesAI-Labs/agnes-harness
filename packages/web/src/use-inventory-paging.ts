import type { NavigationHistory } from '@agnes/web-client'
import { useCallback, useEffect, useLayoutEffect, useRef } from 'react'
import { currentMode, supportsPaging } from './session-inventory.js'

export function useInventoryPaging(
  history: NavigationHistory,
  view: ReturnType<NavigationHistory['getSnapshot']>,
  leading: boolean,
  searching: boolean,
) {
  const section = useRef<HTMLElement>(null)
  const paged = supportsPaging(history)
  const owner = !leading && paged
  const failed = view.status === 'error' || view.error !== undefined
  const more = owner && !searching && !!view.hasMore && !failed

  useLayoutEffect(() => {
    if (!owner) return
    return () => history.cancelPageRead?.()
  }, [history, owner])

  // Only leaving a search cancels its full read. Editing a nonempty query shares that read.
  useLayoutEffect(() => {
    if (!owner || !searching) return
    return () => {
      const current = history.getSnapshot()
      if (currentMode(current) === 'archived' && current.status === 'loading') history.cancelPageRead?.()
    }
  }, [history, owner, searching])

  useEffect(() => {
    if (leading || failed || view.status !== 'idle' || view.loaded) return
    // Legacy hosts can invalidate with another idle snapshot and no loaded flag.
    if (!paged) void history.ensureLoaded?.()
    else if (searching && history.ensureLoaded) void history.ensureLoaded()
    else if (!view.hasMore || !view.rows.length) void history.ensurePage()
    else if (searching) void history.loadMore()
  }, [history, view, leading, failed, paged, searching])

  const loadMore = useCallback(() => {
    const current = history.getSnapshot()
    if (current.status === 'idle' && current.hasMore && current.error === undefined) void history.loadMore?.()
  }, [history])

  useLayoutEffect(() => {
    const nav = section.current?.closest<HTMLElement>('#sessions')
    if (!nav || !more || view.status !== 'idle') return
    // A visible footer alone is not demand: folded groups can stay short through many pages.
    let previous = nav.scrollTop
    const scroll = () => {
      const { scrollTop, scrollHeight, clientHeight } = nav
      const down = scrollTop > previous
      previous = scrollTop
      if (
        down &&
        clientHeight > 0 &&
        scrollHeight > clientHeight &&
        scrollHeight - clientHeight - scrollTop < 128
      )
        loadMore()
    }
    nav.addEventListener('scroll', scroll, { passive: true })
    return () => nav.removeEventListener('scroll', scroll)
  }, [more, view.status, loadMore])

  const retry = () => {
    if (paged && history.retryPage) void history.retryPage()
    else void history.reload()
  }
  return { section, failed, more, loadMore, retry, complete: view.loaded ?? !paged }
}
