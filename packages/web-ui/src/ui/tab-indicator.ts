import { useLayoutEffect, useRef } from 'react'

/** Move the underline between tabs whose labels can differ in width and change with the locale. */
export function useTabIndicator(selected: string) {
  const ref = useRef<HTMLDivElement>(null)
  // biome-ignore lint/correctness/useExhaustiveDependencies: the selected tab changes which DOM box is measured.
  useLayoutEffect(() => {
    const tabs = ref.current
    if (!tabs) return
    const active = tabs.querySelector<HTMLElement>('[aria-selected="true"]')
    if (!active) return
    const measure = () => {
      if (!active.offsetWidth) return
      tabs.style.setProperty('--tab-indicator-offset', `${active.offsetLeft}px`)
      tabs.style.setProperty('--tab-indicator-width', `${active.offsetWidth}px`)
      tabs.dataset.tabIndicator = ''
    }
    let settled = false
    let resizeFrame: number | undefined
    const observer =
      typeof ResizeObserver === 'function'
        ? new ResizeObserver(() => {
            if (!settled) return
            if (typeof requestAnimationFrame === 'function') {
              if (resizeFrame !== undefined) cancelAnimationFrame(resizeFrame)
              resizeFrame = requestAnimationFrame(() => {
                resizeFrame = undefined
                measure()
              })
            } else {
              measure()
            }
          })
        : undefined
    observer?.observe(tabs)
    observer?.observe(active)
    const panelId = active.getAttribute('aria-controls')
    const panel = panelId ? tabs.ownerDocument.getElementById(panelId) : null
    if (panel?.hasAttribute('data-settings-tab-panel')) panel.removeAttribute('data-settings-tab-panel')
    const nextFrame =
      typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame(() => {
            settled = true
            measure()
            panel?.setAttribute('data-settings-tab-panel', '')
          })
        : undefined
    if (nextFrame === undefined) {
      settled = true
      measure()
      panel?.setAttribute('data-settings-tab-panel', '')
    }
    return () => {
      observer?.disconnect()
      if (nextFrame !== undefined) cancelAnimationFrame(nextFrame)
      if (resizeFrame !== undefined) cancelAnimationFrame(resizeFrame)
      panel?.removeAttribute('data-settings-tab-panel')
    }
  }, [selected])
  return ref
}
