import type { ReactNode } from 'react'
import { Button } from './button.js'

export type CatalogCardProps = Readonly<{
  id?: string
  icon: ReactNode
  title: ReactNode
  titleLabel?: string
  badge?: ReactNode
  description?: ReactNode
  actions?: ReactNode
  children?: ReactNode
  onOpen?: (() => void) | undefined
  testId?: string
  pluginId?: string
  className?: string
}>

/** Compact catalog card used in two-column marketplace and installed grids. */
export function CatalogCard({
  id,
  icon,
  title,
  titleLabel,
  badge,
  description,
  actions,
  children,
  onOpen,
  testId,
  pluginId,
  className,
}: CatalogCardProps) {
  return (
    <article
      id={id}
      className={['agh-catalog-card', className].filter(Boolean).join(' ')}
      data-testid={testId}
      data-plugin-id={pluginId}
    >
      <div className="agh-catalog-card-icon">{icon}</div>
      <div className="agh-catalog-card-body">
        <div className="agh-catalog-card-head">
          {onOpen ? (
            <Button
              appearance="ghost"
              size="small"
              className="agh-catalog-card-title"
              aria-label={titleLabel}
              onClick={onOpen}
            >
              {title}
            </Button>
          ) : (
            <span className="agh-catalog-card-title-text">{title}</span>
          )}
          {badge ? <span className="agh-catalog-card-badge">{badge}</span> : null}
        </div>
        {description ? <p className="agh-catalog-card-desc">{description}</p> : null}
        {children ? <div className="agh-catalog-card-extra">{children}</div> : null}
      </div>
      {actions ? <div className="agh-catalog-card-actions">{actions}</div> : null}
    </article>
  )
}
