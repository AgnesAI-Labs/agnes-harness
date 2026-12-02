import type { Ref } from 'react'
import { Button } from './button.js'

export type CatalogCategoryChipItem = Readonly<{
  id: string
  label: string
}>

export type CatalogCategoryChipsProps = Readonly<{
  items: readonly CatalogCategoryChipItem[]
  activeId?: string | undefined
  ariaLabel: string
  onSelect(id: string): void
  barRef?: Ref<HTMLDivElement>
  testId?: string
}>

/** Sticky horizontal row of category anchor chips for market lists. */
export function CatalogCategoryChips({
  items,
  activeId,
  ariaLabel,
  onSelect,
  barRef,
  testId,
}: CatalogCategoryChipsProps) {
  if (items.length === 0) return null
  return (
    <nav
      ref={barRef}
      className="agh-catalog-chips"
      aria-label={ariaLabel}
      data-testid={testId ?? 'catalog-category-chips'}
    >
      {items.map((item) => {
        const active = item.id === activeId
        return (
          <Button
            key={item.id}
            appearance="ghost"
            size="small"
            className="agh-catalog-chip"
            data-active={active || undefined}
            aria-current={active ? 'true' : undefined}
            data-category-id={item.id}
            onClick={() => onSelect(item.id)}
          >
            {item.label}
          </Button>
        )
      })}
    </nav>
  )
}
