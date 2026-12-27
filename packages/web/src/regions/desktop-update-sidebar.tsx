import { useDesktopUpdater } from '@agnes/web-admin/settings/use-desktop-updater'
import { versionCatalog } from '@agnes/web-admin/settings/version-locale'
import { Button, IconButton, Tooltip, useUiText } from '@agnes/web-ui'
import { useState } from 'react'

function openDiagnosticsSettings(): void {
  document.dispatchEvent(
    new CustomEvent('agnes:open-settings', {
      bubbles: true,
      cancelable: true,
      detail: { section: 'diagnostics', localOnly: true },
    }),
  )
}

export function DesktopUpdateFooterChip() {
  const updater = useDesktopUpdater()
  const { t } = useUiText('@agnes/web/runtime-version', versionCatalog)
  if (!updater.available || !updater.snapshot) return null

  const { currentVersion, state } = updater.snapshot
  const dotTone =
    state.kind === 'ready'
      ? 'ready'
      : state.kind === 'blocked-busy' || state.kind === 'manual-required'
        ? 'warn'
        : undefined
  const label = t('sidebarVersionTooltip', { version: currentVersion })

  return (
    <span className="desktop-update-chip-slot">
      <Tooltip title={label}>
        <Button
          appearance="ghost"
          size="small"
          className="desktop-update-chip"
          data-testid="desktop-version-chip"
          data-update-state={state.kind}
          aria-label={label}
          onClick={openDiagnosticsSettings}
        >
          {dotTone && (
            <span
              className="desktop-update-chip-dot"
              data-tone={dotTone}
              data-testid="desktop-version-chip-dot"
              aria-hidden="true"
            />
          )}
          <span className="desktop-update-chip-label">v{currentVersion}</span>
          {state.kind === 'downloading' && (
            <span className="desktop-update-chip-progress" data-testid="desktop-version-chip-progress">
              {state.percent}%
            </span>
          )}
        </Button>
      </Tooltip>
    </span>
  )
}

export function DesktopUpdateReadyCard() {
  const updater = useDesktopUpdater()
  const { t } = useUiText('@agnes/web/runtime-version', versionCatalog)
  const [dismissedVersion, setDismissedVersion] = useState<string | null>(null)
  if (!updater.available || !updater.snapshot) return null

  const { state } = updater.snapshot
  if (state.kind !== 'ready' && state.kind !== 'blocked-busy' && state.kind !== 'manual-required') {
    return null
  }
  if (dismissedVersion === state.targetVersion) return null

  const title =
    state.kind === 'blocked-busy'
      ? t('sidebarBlockedTitle', { version: state.targetVersion })
      : state.kind === 'manual-required'
        ? t('sidebarManualTitle', { version: state.targetVersion })
        : t('sidebarReadyTitle', { version: state.targetVersion })

  return (
    <section
      className="desktop-update-ready-card"
      data-testid="desktop-update-ready-card"
      data-update-state={state.kind}
      aria-label={title}
    >
      <div className="desktop-update-ready-card-head">
        <span className="desktop-update-ready-card-title">{title}</span>
        <IconButton
          name="x"
          iconSize={16}
          size="small"
          className="desktop-update-ready-card-dismiss"
          label={t('sidebarDismiss')}
          data-testid="desktop-update-card-dismiss"
          onClick={() => setDismissedVersion(state.targetVersion)}
        />
      </div>
      <div className="desktop-update-ready-card-actions">
        {state.kind === 'manual-required' ? (
          <Button
            appearance="primary"
            size="small"
            data-testid="desktop-update-card-primary"
            onClick={() => void updater.openManualInstaller()}
          >
            {t('desktopOpenInstaller')}
          </Button>
        ) : (
          <Button
            appearance="primary"
            size="small"
            data-testid="desktop-update-card-primary"
            onClick={() => void updater.installAndRestart()}
          >
            {state.kind === 'blocked-busy' ? t('desktopRecheckInstall') : t('desktopInstallRestart')}
          </Button>
        )}
        <Button
          type="text"
          size="small"
          data-testid="desktop-update-card-details"
          onClick={openDiagnosticsSettings}
        >
          {t('sidebarDetails')}
        </Button>
      </div>
    </section>
  )
}
