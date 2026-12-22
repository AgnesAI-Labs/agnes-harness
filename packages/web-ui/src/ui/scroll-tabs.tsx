import {
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useRef,
} from 'react'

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
  const root = useRef<HTMLDivElement>(null)
  const viewport = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const tabs = useRef(new Map<Key, HTMLButtonElement>())
  const focused = useRef<Key>()
  const pointerPress = useRef(false)
  const selected = items.findIndex((item) => item.key === activeKey)
  // A direct link can show guidance for an unavailable tab. Keep one visible keyboard entry
  // without marking a different panel as selected.
  const entryKey = items[selected]?.key ?? items[0]?.key
  const tabStop = () => items.find((item) => item.key === focused.current)?.key ?? entryKey
  const activeScroller = useCallback((): HTMLDivElement | null => {
    const list = listRef.current
    if (list && list.scrollWidth - list.clientWidth > 1) return list
    return viewport.current
  }, [])
  const syncOverflow = useCallback(() => {
    const scroller = activeScroller()
    if (!scroller) return
    const max = Math.max(0, scroller.scrollWidth - scroller.clientWidth)
    const start = scroller.scrollLeft > 4
    const end = max - scroller.scrollLeft > 4
    for (const host of [root.current, viewport.current, listRef.current]) {
      if (!host) continue
      if (start) host.dataset.overflowStart = 'true'
      else delete host.dataset.overflowStart
      if (end) host.dataset.overflowEnd = 'true'
      else delete host.dataset.overflowEnd
    }
  }, [activeScroller])
  const revealTab = useCallback(
    (key: Key) => {
      const scroller = activeScroller()
      const picked = tabs.current.get(key)
      if (!picked || !scroller) return
      const max = Math.max(0, scroller.scrollWidth - scroller.clientWidth)
      if (max <= 4) return
      if (scroller === listRef.current) {
        picked.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
        syncOverflow()
        return
      }
      const bounds = scroller.getBoundingClientRect()
      const target = picked.getBoundingClientRect()
      const safePad = 56
      if (target.left < bounds.left + safePad) {
        scroller.scrollLeft = Math.max(0, scroller.scrollLeft + (target.left - bounds.left) - safePad)
      } else if (target.right > bounds.right - safePad) {
        scroller.scrollLeft = Math.min(max, scroller.scrollLeft + (target.right - bounds.right) + safePad)
      }
      syncOverflow()
    },
    [activeScroller, syncOverflow],
  )
  const setTabStop = (key: Key | undefined) => {
    const previousKey = tabStop()
    focused.current = key
    const nextKey = tabStop()
    const previous = previousKey === undefined ? undefined : tabs.current.get(previousKey)
    const next = nextKey === undefined ? undefined : tabs.current.get(nextKey)
    if (previous === next) return
    if (previous) previous.tabIndex = -1
    if (next) next.tabIndex = 0
  }
  useEffect(() => {
    const scroller = viewport.current
    const list = listRef.current
    if (!scroller) return
    syncOverflow()
    const frame = requestAnimationFrame(syncOverflow)
    let alive = true
    void document.fonts?.ready.then(() => {
      if (alive) syncOverflow()
    })
    scroller.addEventListener('scroll', syncOverflow, { passive: true })
    list?.addEventListener('scroll', syncOverflow, { passive: true })
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(syncOverflow)
    observer?.observe(scroller)
    if (list) observer?.observe(list)
    return () => {
      alive = false
      cancelAnimationFrame(frame)
      scroller.removeEventListener('scroll', syncOverflow)
      list?.removeEventListener('scroll', syncOverflow)
      observer?.disconnect()
    }
  }, [syncOverflow])
  useEffect(() => {
    if (entryKey === undefined) return
    const frame = requestAnimationFrame(() => revealTab(entryKey))
    return () => cancelAnimationFrame(frame)
  }, [entryKey, revealTab])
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
    tabs.current.get(next.key)?.focus({ preventScroll: true })
    revealTab(next.key)
  }
  return (
    <div ref={root} className={['agh-scroll-tabs', className].filter(Boolean).join(' ')}>
      <div ref={viewport} className="agh-scroll-tabs-viewport">
        <div
          ref={listRef}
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
              tabIndex={key === tabStop() ? 0 : -1}
              ref={(node) => {
                if (node) tabs.current.set(key, node)
                else tabs.current.delete(key)
              }}
              onPointerDown={() => {
                pointerPress.current = true
              }}
              onClick={(event) => {
                pointerPress.current = false
                onChange(key, event.detail > 0)
              }}
              onFocus={() => {
                setTabStop(key)
                if (!pointerPress.current) revealTab(key)
                pointerPress.current = false
              }}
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
