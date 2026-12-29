import { type ReactNode, useLayoutEffect, useRef } from 'react'

/** Keep the catalog's DOM/tab order. CSS owns column widths and breakpoints. */
export function MarketGallery({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const gallery = ref.current
    if (!gallery || typeof ResizeObserver !== 'function') return
    let cards: HTMLElement[] = []
    const layout = () => {
      if (!gallery.clientWidth) return
      const css = getComputedStyle(gallery)
      const columns = css.gridTemplateColumns.split(' ').length
      const gap = Number.parseFloat(css.rowGap) || 0
      const heights = cards.map((card) => card.getBoundingClientRect().height)
      const ends = Array<number>(columns).fill(0)
      cards.forEach((card, index) => {
        const top = Math.min(...ends)
        const column = ends.indexOf(top)
        card.style.gridColumn = `${column + 1} / span 1`
        card.style.top = `${top}px`
        ends[column] = top + (heights[index] ?? 0) + gap
      })
      gallery.style.height = `${Math.max(0, Math.max(...ends) - gap)}px`
    }
    gallery.dataset.masonry = ''
    const sizes = new ResizeObserver(layout)
    // Appends, source changes and pinning can all change the list without a resize.
    const sync = () => {
      sizes.disconnect()
      cards = Array.from(gallery.children) as HTMLElement[]
      for (const card of cards) sizes.observe(card, { box: 'border-box' })
      layout()
    }
    const list = new MutationObserver(sync)
    list.observe(gallery, { childList: true })
    sync()
    return () => {
      list.disconnect()
      sizes.disconnect()
      delete gallery.dataset.masonry
      gallery.style.removeProperty('height')
      for (const card of cards) {
        card.style.removeProperty('grid-column')
        card.style.removeProperty('top')
      }
    }
  }, [])
  return (
    <div className="plugins-page-gallery" ref={ref} data-testid="market-list">
      {children}
    </div>
  )
}
