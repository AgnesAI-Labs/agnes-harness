import { type RefObject, useEffect } from 'react'

/** Wheel scrolling moves cards beneath a stationary mouse. Avoid animating those incidental hovers. */
export function useMarketScrollMotion(anchor: RefObject<HTMLElement>): void {
  useEffect(() => {
    const panel = anchor.current?.closest<HTMLElement>('[data-plugin-tab="market"]')
    const scrollport = panel?.closest('#home-page')
    if (!panel || !scrollport) return
    let end: number | undefined
    const stop = () => {
      window.clearTimeout(end)
      end = undefined
      panel.removeAttribute('data-wheel-scrolling')
    }
    const extend = () => {
      window.clearTimeout(end)
      end = window.setTimeout(stop, 140)
    }
    const wheel = (event: Event) => {
      if (panel.hidden || (event as WheelEvent).ctrlKey) return
      if (end === undefined) panel.setAttribute('data-wheel-scrolling', '')
      extend()
    }
    const scroll = () => {
      if (end !== undefined) extend()
    }
    scrollport.addEventListener('wheel', wheel, { passive: true })
    scrollport.addEventListener('scroll', scroll, { passive: true })
    scrollport.addEventListener('pointerdown', stop, { capture: true, passive: true })
    return () => {
      stop()
      scrollport.removeEventListener('wheel', wheel)
      scrollport.removeEventListener('scroll', scroll)
      scrollport.removeEventListener('pointerdown', stop, true)
    }
  }, [anchor])
}
