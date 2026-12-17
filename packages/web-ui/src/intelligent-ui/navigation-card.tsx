import type { UiSurface } from '@agnes/protocol/gen/intelligent-ui'
import { useId } from 'react'
import { Button } from '../ui/button.js'
import { Icon } from '../ui/icon.js'
import { useUiText } from '../ui-locale.js'
import { CustomUiComponent, type CustomUiRenderer } from './custom.js'
import { INTELLIGENT_UI_NAMESPACE, intelligentUiCatalog } from './locales.js'
import { DetailCard } from './presets.js'
import { surfaceIcon, surfaceTitle } from './summary.js'

const NOOP_ACTION = () => {}

export interface NavigationDetailCardProps {
  surface: UiSurface
  navigationLabel: string
  disabled?: boolean
  unavailableReason?: string
  testId?: string
  renderCustom?: CustomUiRenderer | undefined
  onOpen(): void
}

/** HTML5-valid interactive wrapper around a read-only inline navigation card surface. */
export function NavigationDetailCard({
  surface,
  navigationLabel,
  disabled = false,
  unavailableReason,
  testId,
  renderCustom,
  onOpen,
}: NavigationDetailCardProps) {
  const { t } = useUiText(INTELLIGENT_UI_NAMESPACE, intelligentUiCatalog)
  const titleId = useId()
  const descId = useId()
  const component = surface.components[0]
  if (!component) return null
  if ('fallback' in component) {
    if (component.actionIds.length > 0) return null
  } else if (component.kind !== 'detail-card') {
    return null
  }

  const cardTestId = testId ?? `navigation-card-${surface.id}`
  const triggerTestId = testId ? `${testId}-trigger` : `navigation-card-trigger-${surface.id}`

  return (
    <article
      className="agnes-intelligent-surface agnes-navigation-card"
      data-testid={cardTestId}
      data-in-answer="true"
      data-disabled={disabled || undefined}
      aria-labelledby={titleId}
    >
      <Button
        htmlType="button"
        appearance="ghost"
        className="agnes-navigation-card-trigger"
        data-testid={triggerTestId}
        disabled={disabled}
        aria-labelledby={titleId}
        aria-describedby={descId}
        onClick={onOpen}
      />
      <header>
        <span className="agnes-intelligent-icon" aria-hidden="true">
          <Icon name={surfaceIcon(surface)} />
        </span>
        <div className="agnes-intelligent-heading">
          <h3 id={titleId}>{surfaceTitle(surface, t)}</h3>
          {surface.summary && <p className="agnes-intelligent-meta">{surface.summary}</p>}
        </div>
      </header>
      {'fallback' in component ? (
        <div className="agnes-intelligent-body agnes-navigation-card-custom-body">
          <CustomUiComponent
            component={component}
            surface={surface}
            disabled={true}
            onAction={NOOP_ACTION}
            {...(renderCustom ? { render: renderCustom } : {})}
          />
        </div>
      ) : (
        <div className="agnes-intelligent-body">
          <DetailCard
            id={component.id}
            fields={component.fields}
            data={surface.data[component.dataKey]}
            {...(component.statusKey !== undefined ? { statusKey: component.statusKey } : {})}
            {...(component.secondaryKey !== undefined ? { secondaryKey: component.secondaryKey } : {})}
          />
        </div>
      )}
      <footer className="agnes-intelligent-footer agnes-navigation-card-footer">
        {disabled ? (
          <span id={descId} className="agnes-navigation-card-unavailable">
            {unavailableReason ?? t('ui.navigationUnavailable')}
          </span>
        ) : (
          <>
            <span id={descId} className="agnes-navigation-card-action">
              {navigationLabel}
            </span>
            <Icon name="chevron-right" className="agnes-navigation-card-chevron" aria-hidden="true" />
          </>
        )}
      </footer>
    </article>
  )
}
