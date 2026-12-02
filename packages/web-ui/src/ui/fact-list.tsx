import type { HTMLAttributes, ReactNode } from 'react'
import { Icon } from './icon.js'
import type { IconName } from './icon-set.js'

type DataAttributes = { [name: `data-${string}`]: string | number | boolean | undefined }

export type FactRow = Readonly<{
  key?: string
  label: ReactNode
  value: ReactNode
  mono?: boolean
  testId?: string
}>

export type FactListProps = HTMLAttributes<HTMLDListElement> &
  DataAttributes & {
    rows: readonly FactRow[]
    /** Omit the outer card frame when nested inside an already-framed card or disclosure. */
    flat?: boolean | undefined
  }

/**
 * Structured Apple-style key-value list: clean surface, subtle row dividers, aligned labels and
 * non-overflowing values across desktop and mobile viewports.
 */
export function FactList({ rows, flat = false, className, ...props }: FactListProps) {
  if (!rows.length) return null
  return (
    <dl
      {...props}
      data-flat={flat ? 'true' : undefined}
      className={['agh-fact-list', className].filter(Boolean).join(' ')}
    >
      {rows.map((row, index) => (
        <div
          key={row.key ?? (typeof row.label === 'string' ? row.label : String(index))}
          className="agh-fact-row"
          data-mono={row.mono ? 'true' : undefined}
          data-testid={row.testId}
        >
          <dt className="agh-fact-label">{row.label}</dt>
          <dd className="agh-fact-value">{row.value}</dd>
        </div>
      ))}
    </dl>
  )
}

export type CapabilityListProps = HTMLAttributes<HTMLUListElement> &
  DataAttributes & {
    items: readonly string[]
    /** Leading icon shown beside each declared capability item. */
    icon?: IconName | undefined
    /** Visual presentation: pill tags or structured rows inside a grouped surface. */
    variant?: 'rows' | 'tags' | undefined
  }

/**
 * Structured capability list replacing raw HTML bullets. Renders either clean inset rows or
 * compact chips with zero list-style-disc clutter.
 */
export function CapabilityList({
  items,
  icon = 'shield-check',
  variant = 'rows',
  className,
  ...props
}: CapabilityListProps) {
  if (!items.length) return null
  return (
    <ul
      {...props}
      data-variant={variant}
      className={['agh-capability-list', className].filter(Boolean).join(' ')}
    >
      {items.map((item) => (
        <li key={item} className="agh-capability-item">
          {variant === 'rows' && <Icon name={icon} size={16} className="agh-capability-icon" />}
          <span className="agh-capability-label">{item}</span>
        </li>
      ))}
    </ul>
  )
}
