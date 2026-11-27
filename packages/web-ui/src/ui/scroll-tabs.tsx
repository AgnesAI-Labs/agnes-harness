import { type CSSProperties, type KeyboardEvent, type ReactNode, useEffect, useId, useRef } from 'react'

type ScrollTab<Key extends string> = {
  key: Key
  label: ReactNode
  children: ReactNode
}

/** A compact tab list that scrolls on narrow viewports and keeps its panels mounted. */
export function ScrollTabs<Key extends string>({
  activeKey,
  className,
  items,
  label,
  onChange,
}: {
  activeKey: Key
  className?: string
  items: readonly ScrollTab<Key>[]
  label: string
  onChange(key: Key, pointer: boolean): void
}) {
  const id = useId()
  const viewport = useRef<HTMLDivElement>(null)
  const tabs = useRef(new Map<Key, HTMLButtonElement>())
  const focused = useRef<Key>()
  const selected = items.findIndex((item) => item.key === activeKey)
  const setTabStop = (key: Key | undefined) => {
    const previous = tabs.current.get(focused.current ?? activeKey)
    const next = tabs.current.get(key ?? activeKey)
    focused.current = key
    if (previous === next) return
    if (previous) previous.tabIndex = -1
    if (next) next.tabIndex = 0
  }
  useEffect(() => {
    const scroller = viewport.current
    if (!scroller) return
    const sync = () => {
      const max = Math.max(0, scroller.scrollWidth - scroller.clientWidth)
      const start = scroller.scrollLeft > 4
      const end = max - scroller.scrollLeft > 4
      if (start) scroller.dataset.overflowStart = 'true'
      else delete scroller.dataset.overflowStart
      if (end) scroller.dataset.overflowEnd = 'true'
      else delete scroller.dataset.overflowEnd
    }
    sync()
    scroller.addEventListener('scroll', sync, { passive: true })
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(sync)
    observer?.observe(scroller)
    if (scroller.firstElementChild) observer?.observe(scroller.firstElementChild)
    return () => {
      scroller.removeEventListener('scroll', sync)
      observer?.disconnect()
    }
  }, [])
  useEffect(() => {
    if (!window.matchMedia?.('(max-width: 767px)').matches) return
    const frame = requestAnimationFrame(() => {
      const scroller = viewport.current
      const picked = tabs.current.get(activeKey)
      if (!picked || !scroller) return
      const bounds = scroller.getBoundingClientRect()
      const target = picked.getBoundingClientRect()
      // A direct link or history traversal can pick a tab outside the visible strip.
      if (target.left < bounds.left) scroller.scrollLeft += target.left - bounds.left
      else if (target.right > bounds.right) scroller.scrollLeft += target.right - bounds.right
    })
    return () => cancelAnimationFrame(frame)
  }, [activeKey])
  const move = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const first = items[0]
    const last = items.at(-1)
    const direction = event.currentTarget.closest('[dir="rtl"]') ? -1 : 1
    const next =
      event.key === 'Home'
        ? first
        : event.key === 'End'
          ? last
          : event.key === 'ArrowRight'
            ? items[(index + direction + items.length) % items.length]
            : event.key === 'ArrowLeft'
              ? items[(index - direction + items.length) % items.length]
              : undefined
    if (!next) return
    event.preventDefault()
    tabs.current.get(next.key)?.focus()
  }
  return (
    <div className={['agh-scroll-tabs', className].filter(Boolean).join(' ')}>
      <div ref={viewport} className="agh-scroll-tabs-viewport">
        <div
          className="agh-scroll-tabs-list"
          role="tablist"
          aria-label={label}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) setTabStop(undefined)
          }}
        >
          <span
            aria-hidden="true"
            className="agh-scroll-tabs-ink"
            style={{ '--agh-scroll-tab-index': Math.max(selected, 0) } as CSSProperties}
          />
          {items.map(({ key, label }, index) => (
            <button
              key={key}
              id={`${id}-tab-${index}`}
              type="button"
              role="tab"
              aria-controls={`${id}-panel-${index}`}
              aria-selected={index === selected}
              tabIndex={key === (focused.current ?? activeKey) ? 0 : -1}
              ref={(node) => {
                if (node) tabs.current.set(key, node)
                else tabs.current.delete(key)
              }}
              onClick={(event) => onChange(key, event.detail > 0)}
              onFocus={() => setTabStop(key)}
              onKeyDown={(event) => move(event, index)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      {items.map(({ key, children }, index) => (
        <div
          key={key}
          id={`${id}-panel-${index}`}
          className="agh-scroll-tabs-panel"
          role="tabpanel"
          aria-labelledby={`${id}-tab-${index}`}
          hidden={index !== selected}
        >
          {children}
        </div>
      ))}
    </div>
  )
}
