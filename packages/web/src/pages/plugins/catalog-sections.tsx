import { Button, CatalogCategoryChips } from '@agnes/web-ui'
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CatalogCategory, CatalogGroup } from './catalog-order.js'

export {
  AGH_NATIVE_CATEGORY,
  type CatalogCategory,
  type CatalogGroup,
  catalogCategories,
  compareCatalogCategories,
  groupCatalog,
  UNCATEGORIZED_SECTION,
} from './catalog-order.js'

const LIST_TOP_SECTION = 'all'
const SECTION_SCROLL_GAP = 6
export const SECTION_PAGE_SIZE = 10

function findScrollParent(node: HTMLElement | null): HTMLElement | null {
  const home = node?.closest<HTMLElement>('.home-page-host')
  if (home) return home
  let current = node?.parentElement ?? null
  while (current) {
    const overflowY = window.getComputedStyle(current).overflowY
    if (overflowY === 'auto' || overflowY === 'scroll') return current
    current = current.parentElement
  }
  return null
}

function useSectionScrollSpy(keys: readonly string[]) {
  const barRef = useRef<HTMLDivElement | null>(null)
  const nodesRef = useRef(new Map<string, HTMLElement>())
  const pickedRef = useRef<string | undefined>(undefined)
  const [activeId, setActiveId] = useState<string>(LIST_TOP_SECTION)

  const setNode = useCallback((key: string, node: HTMLElement | null) => {
    if (node) nodesRef.current.set(key, node)
    else nodesRef.current.delete(key)
  }, [])

  useEffect(() => {
    const bar = barRef.current
    if (!bar || keys.length === 0) return
    const scroller = findScrollParent(bar)
    if (!scroller) return
    let frame = 0
    const update = () => {
      frame = 0
      if (pickedRef.current) {
        setActiveId(pickedRef.current)
        return
      }
      const scrollerTop = scroller.getBoundingClientRect().top
      const offset = bar.getBoundingClientRect().bottom - scrollerTop + SECTION_SCROLL_GAP
      let current = LIST_TOP_SECTION
      for (const key of keys) {
        const element = nodesRef.current.get(key)
        if (!element) continue
        if (element.getBoundingClientRect().top - scrollerTop <= offset) current = key
        else break
      }
      setActiveId(current)
    }
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(update)
    }
    const release = (event: Event) => {
      if (event.type !== 'wheel' && event.target instanceof Node && bar.contains(event.target)) return
      pickedRef.current = undefined
    }
    frame = requestAnimationFrame(update)
    scroller.addEventListener('scroll', onScroll, { passive: true })
    for (const type of ['wheel', 'touchstart', 'keydown', 'mousedown'] as const)
      scroller.addEventListener(type, release, { passive: true })
    return () => {
      scroller.removeEventListener('scroll', onScroll)
      for (const type of ['wheel', 'touchstart', 'keydown', 'mousedown'] as const)
        scroller.removeEventListener(type, release)
      if (frame) cancelAnimationFrame(frame)
    }
  }, [keys])

  const scrollTo = useCallback((id: string) => {
    pickedRef.current = id
    setActiveId(id)
    const bar = barRef.current
    const scroller = bar ? findScrollParent(bar) : null
    if (id === LIST_TOP_SECTION) {
      scroller?.scrollTo({ top: 0, behavior: 'smooth' })
      return
    }
    const element = nodesRef.current.get(id)
    if (!element) return
    if (!scroller || !bar) {
      element.scrollIntoView({ behavior: 'smooth', block: 'start' })
      return
    }
    const scrollerTop = scroller.getBoundingClientRect().top
    const barHeight = bar.getBoundingClientRect().height
    const top =
      element.getBoundingClientRect().top - scrollerTop + scroller.scrollTop - barHeight - SECTION_SCROLL_GAP
    scroller.scrollTo({ top: Math.ceil(Math.max(top, 0)), behavior: 'smooth' })
  }, [])

  return { barRef, activeId, scrollTo, setNode }
}

/** Sticky category chip bar + grouped two-column card sections with per-category fold/expand. */
export function CatalogSections<Item>({
  categories,
  groups,
  renderItem,
  allLabel,
  ariaLabel,
  foldLabels,
  testId,
}: {
  categories: readonly CatalogCategory[]
  groups: readonly CatalogGroup<Item>[]
  renderItem(item: Item): ReactNode
  allLabel: string
  ariaLabel: string
  foldLabels?: Readonly<{ showAll(count: number): string; showLess: string }>
  testId?: string
}) {
  const [expanded, setExpanded] = useState<Readonly<Record<string, boolean>>>({})
  const visibleCategories = useMemo(() => {
    const known = categories.filter((category) => groups.some((group) => group.key === category.id))
    const seen = new Set(known.map((category) => category.id))
    const extras = groups
      .filter((group) => !seen.has(group.key))
      .map((group) => ({ id: group.key, label: group.label }))
    return [...known, ...extras]
  }, [categories, groups])
  const keys = useMemo(() => groups.map((group) => group.key), [groups])
  const { barRef, activeId, scrollTo, setNode } = useSectionScrollSpy(keys)
  const chipItems = useMemo(
    () =>
      visibleCategories.length > 0 ? [{ id: LIST_TOP_SECTION, label: allLabel }, ...visibleCategories] : [],
    [visibleCategories, allLabel],
  )
  return (
    <div className="plugins-market-sections" data-testid={testId}>
      {chipItems.length > 0 && (
        <CatalogCategoryChips
          barRef={barRef}
          items={chipItems}
          activeId={activeId}
          ariaLabel={ariaLabel}
          onSelect={scrollTo}
        />
      )}
      {groups.map((group) => {
        const isExpanded = !!expanded[group.key]
        const foldable = foldLabels !== undefined && group.items.length > SECTION_PAGE_SIZE
        const shown = foldable && !isExpanded ? group.items.slice(0, SECTION_PAGE_SIZE) : group.items
        return (
          <section
            key={group.key}
            ref={(node) => setNode(group.key, node)}
            className="plugins-market-section"
            data-category-section={group.key}
          >
            <header className="plugins-market-section-head">
              <h2>
                {group.label}
                <span className="plugins-market-section-count">{group.items.length}</span>
              </h2>
            </header>
            <div className="plugins-market-grid">{shown.map((item) => renderItem(item))}</div>
            {foldable && (
              <div className="plugins-market-fold">
                <Button
                  appearance="link"
                  size="small"
                  onClick={() => setExpanded((current) => ({ ...current, [group.key]: !current[group.key] }))}
                >
                  {isExpanded ? foldLabels.showLess : foldLabels.showAll(group.items.length)}
                </Button>
              </div>
            )}
          </section>
        )
      })}
    </div>
  )
}
