import { Button, useUiText } from '@agnes/web-ui'
import type { DesktopUpdateNotes, DesktopUpdaterState } from './desktop-updater-types.js'
import { type DesktopUpdaterController, useDesktopUpdater } from './use-desktop-updater.js'
import type { VersionCheckState } from './use-version-check.js'
import { versionCatalog } from './version-locale.js'

const REPO = 'https://github.com/AgnesAI-Labs/agnes-harness'
const failureKeys: Readonly<Record<string, string>> = {
  'github-rate-limit': 'rateLimit',
  'github-timeout': 'timeout',
  'github-response-too-large': 'tooLarge',
  'github-invalid-response': 'invalidResponse',
  'runtime-changed': 'runtimeChanged',
}
const desktopErrorKeys: Readonly<Record<string, string>> = {
  'signing-key-unconfigured': 'desktopErrSigningKeyUnconfigured',
  'invalid-signature': 'desktopErrInvalidSignature',
  'signature-invalid': 'desktopErrInvalidSignature',
  'unknown-signing-key': 'desktopErrUnknownSigningKey',
  'invalid-signing-key': 'desktopErrUnknownSigningKey',
  'sha256-mismatch': 'desktopErrSha256Mismatch',
  'asset-verification-failed': 'desktopErrSha256Mismatch',
  'size-mismatch': 'desktopErrSizeMismatch',
  'daemon-stop-failed': 'desktopErrDaemonStopFailed',
  'manual-upgrade-required': 'desktopErrManualUpgradeRequired',
  'unsupported-platform': 'desktopErrUnsupportedPlatform',
  'network-error': 'desktopErrNetwork',
  'http-error': 'desktopErrNetwork',
  timeout: 'desktopErrNetwork',
  'too-many-redirects': 'desktopErrNetwork',
  'invalid-redirect': 'desktopErrNetwork',
  'untrusted-url': 'desktopErrNetwork',
}

function formatMegabytes(bytes: number): string {
  const mb = Math.max(0, bytes) / (1024 * 1024)
  return `${mb.toFixed(1)} MB`
}

function selectNotes(notes: DesktopUpdateNotes, locale: string): readonly string[] {
  if (/^zh\b/i.test(locale) && notes['zh-CN'].length > 0) return notes['zh-CN']
  return notes.en.length > 0 ? notes.en : notes['zh-CN']
}

function desktopTone(state: DesktopUpdaterState): 'ok' | 'pending' | 'warn' | 'fail' | 'unavailable' {
  switch (state.kind) {
    case 'idle':
      return 'unavailable'
    case 'checking':
    case 'downloading':
    case 'checking-busy':
    case 'installing':
      return 'pending'
    case 'up-to-date':
    case 'ready':
      return 'ok'
    case 'blocked-busy':
    case 'manual-required':
      return 'warn'
    case 'error':
      return 'fail'
    default: {
      const _exhaustive: never = state
      return _exhaustive
    }
  }
}

function desktopNotesForState(
  state: DesktopUpdaterState,
): { readonly version: string; readonly notes: DesktopUpdateNotes } | undefined {
  switch (state.kind) {
    case 'downloading':
    case 'ready':
    case 'checking-busy':
    case 'blocked-busy':
    case 'installing':
    case 'manual-required':
      return { version: state.targetVersion, notes: state.notes }
    case 'idle':
    case 'checking':
    case 'up-to-date':
    case 'error':
      return undefined
    default: {
      const _exhaustive: never = state
      return _exhaustive
    }
  }
}

/** One full-width row inside the diagnostics card; its owner supplies the shared check action. */
export function VersionCheck({
  state,
  desktop,
}: {
  state: VersionCheckState
  desktop?: DesktopUpdaterController
}) {
  const { t, locale } = useUiText('@agnes/web/runtime-version', versionCatalog)
  const localDesktop = useDesktopUpdater({ enabled: desktop === undefined })
  const activeDesktop = desktop ?? localDesktop
  const { snapshot, check, readError, checkError, busy } = state
  const build = snapshot?.build

  if (activeDesktop.available) {
    const desktopSnapshot = activeDesktop.snapshot
    const desktopState: DesktopUpdaterState = desktopSnapshot?.state ?? { kind: 'idle' }
    const currentVersion =
      desktopSnapshot?.currentVersion ||
      (build?.version && build.version !== '0.0.0' ? build.version : undefined)
    const commit = desktopSnapshot?.currentCommit ?? build?.commit ?? null
    const isBusy =
      desktopState.kind === 'checking' ||
      desktopState.kind === 'checking-busy' ||
      desktopState.kind === 'installing'
    const tone = desktopTone(desktopState)
    const statusText = (() => {
      switch (desktopState.kind) {
        case 'idle':
          return t('desktopIdle')
        case 'checking':
          return t('desktopChecking')
        case 'up-to-date':
          return t('desktopUpToDate')
        case 'downloading':
          return t('desktopDownloading', {
            version: desktopState.targetVersion,
            percent: desktopState.percent,
          })
        case 'ready':
        case 'blocked-busy':
        case 'manual-required':
          return t('desktopReady', { version: desktopState.targetVersion })
        case 'checking-busy':
          return t('desktopCheckingBusy')
        case 'installing':
          return t('desktopInstalling')
        case 'error':
          return t(desktopErrorKeys[desktopState.code] ?? 'desktopErrGeneric')
        default: {
          const _exhaustive: never = desktopState
          return _exhaustive
        }
      }
    })()

    const notesInfo = desktopNotesForState(desktopState)
    const noteItems = notesInfo ? selectNotes(notesInfo.notes, locale) : []
    const showDetail =
      desktopState.kind === 'downloading' ||
      desktopState.kind === 'blocked-busy' ||
      desktopState.kind === 'manual-required' ||
      noteItems.length > 0

    return (
      <div
        className="agnes-runtime-version-block"
        data-testid="runtime-version-block"
        data-desktop-state={desktopState.kind}
        aria-busy={isBusy}
      >
        <div className="agnes-runtime-version-row">
          <div className="agnes-runtime-version-identity">
            <span className="agnes-runtime-version-mark" aria-hidden="true" />
            <div>
              <strong>{t('currentVersion')}</strong>
              {currentVersion && (
                <code className="agnes-runtime-version-semver" data-testid="runtime-version-semver">
                  v{currentVersion}
                </code>
              )}
              <code title={commit ?? undefined} data-testid="runtime-version-commit">
                {commit ? commit.slice(0, 7) : t('unknown')}
              </code>
            </div>
          </div>
          <div
            className="agnes-runtime-version-result"
            role={desktopState.kind === 'error' || desktopState.kind === 'blocked-busy' ? 'alert' : 'status'}
            data-testid="runtime-version-result"
          >
            <p className="agnes-runtime-version-state" data-state={tone}>
              <span className="agnes-doctor-dot" aria-hidden="true" />
              <span>{statusText}</span>
            </p>
            <div className="agnes-runtime-version-actions">
              {desktopState.kind === 'downloading' && (
                <Button
                  type="text"
                  size="small"
                  data-testid="desktop-updater-cancel"
                  onClick={() => void activeDesktop.cancelDownload()}
                >
                  {t('desktopCancelDownload')}
                </Button>
              )}
              {desktopState.kind === 'ready' && (
                <Button
                  appearance="primary"
                  size="small"
                  data-testid="desktop-updater-install"
                  onClick={() => void activeDesktop.installAndRestart()}
                >
                  {t('desktopInstallRestart')}
                </Button>
              )}
              {desktopState.kind === 'blocked-busy' && (
                <Button
                  appearance="primary"
                  size="small"
                  data-testid="desktop-updater-recheck-install"
                  onClick={() => void activeDesktop.installAndRestart()}
                >
                  {t('desktopRecheckInstall')}
                </Button>
              )}
              {desktopState.kind === 'manual-required' && (
                <Button
                  appearance="primary"
                  size="small"
                  data-testid="desktop-updater-open-installer"
                  onClick={() => void activeDesktop.openManualInstaller()}
                >
                  {t('desktopOpenInstaller')}
                </Button>
              )}
              {desktopState.kind === 'error' && desktopState.retryable && (
                <Button
                  size="small"
                  data-testid="desktop-updater-retry"
                  onClick={() => void activeDesktop.checkForUpdates()}
                >
                  {t('desktopRetry')}
                </Button>
              )}
              {desktopState.kind === 'error' && (
                <Button
                  type="text"
                  size="small"
                  data-testid="desktop-updater-release"
                  onClick={() => void activeDesktop.openReleasePage()}
                >
                  {t('desktopViewRelease')} <span aria-hidden="true">↗</span>
                </Button>
              )}
            </div>
          </div>
        </div>
        {showDetail && (
          <div className="agnes-runtime-version-detail" data-testid="desktop-updater-detail">
            {desktopState.kind === 'downloading' && (
              <div className="agnes-runtime-version-progress-group">
                <div
                  className="agnes-runtime-version-progress"
                  role="progressbar"
                  aria-valuenow={desktopState.percent}
                  aria-valuemin={0}
                  aria-valuemax={100}
                >
                  <span
                    className="agnes-runtime-version-progress-fill"
                    style={{ width: `${Math.min(100, Math.max(0, desktopState.percent))}%` }}
                  />
                </div>
                <span className="agnes-runtime-version-progress-meta" data-testid="desktop-updater-size">
                  {t('desktopDownloadSize', {
                    received: formatMegabytes(desktopState.receivedBytes),
                    total: formatMegabytes(desktopState.totalBytes),
                  })}
                </span>
              </div>
            )}
            {desktopState.kind === 'blocked-busy' && (
              <p
                className="agnes-runtime-version-callout"
                data-tone="danger"
                role="alert"
                data-testid="desktop-updater-busy-banner"
              >
                {desktopState.activeCount > 0
                  ? t('desktopBlockedBusy', { count: desktopState.activeCount })
                  : t('desktopBlockedUnknown')}
              </p>
            )}
            {desktopState.kind === 'manual-required' && (
              <p
                className="agnes-runtime-version-callout"
                data-tone="warn"
                role="status"
                data-testid="desktop-updater-manual-banner"
              >
                {t('desktopManualRequired')}
              </p>
            )}
            {notesInfo && noteItems.length > 0 && (
              <div className="agnes-runtime-version-notes" data-testid="desktop-updater-notes">
                <div className="agnes-runtime-version-notes-header">
                  <span>{t('desktopNotesTitle', { version: notesInfo.version })}</span>
                  <Button
                    type="text"
                    size="small"
                    data-testid="desktop-updater-release"
                    onClick={() => void activeDesktop.openReleasePage()}
                  >
                    {t('desktopViewRelease')} <span aria-hidden="true">↗</span>
                  </Button>
                </div>
                <ul>
                  {noteItems.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
      </div>
    )
  }

  const showDesktopSemver =
    build?.distribution === 'desktop' && typeof build.version === 'string' && build.version !== '0.0.0'
  const hasResult = !readError && !busy && !!(check || checkError)
  const status =
    check?.status === 'same' ? t('same') : check?.status === 'different' ? t('different') : t('unknownStatus')
  const message = readError
    ? `${t('readFailed')} ${t('retryCheck')}`
    : busy
      ? t(snapshot ? 'checking' : 'reading')
      : checkError
        ? t(failureKeys[checkError] ?? 'failed')
        : check
          ? status
          : t('notChecked')
  const tone = readError
    ? 'fail'
    : busy
      ? 'pending'
      : checkError
        ? checkError === 'runtime-changed'
          ? 'warn'
          : 'fail'
        : !check || check.status === 'unknown'
          ? 'unavailable'
          : check.status === 'same'
            ? 'ok'
            : 'warn'
  return (
    <div className="agnes-runtime-version-row" data-testid="runtime-version-block" aria-busy={busy}>
      <div className="agnes-runtime-version-identity">
        <span className="agnes-runtime-version-mark" aria-hidden="true" />
        <div>
          <strong>{t('currentVersion')}</strong>
          {showDesktopSemver && (
            <code className="agnes-runtime-version-semver" data-testid="runtime-version-semver">
              v{build.version}
            </code>
          )}
          <code title={build?.commit ?? undefined} data-testid="runtime-version-commit">
            {build?.commit ? build.commit.slice(0, 7) : t('unknown')}
          </code>
        </div>
      </div>
      <div
        className="agnes-runtime-version-result"
        role={readError ? 'alert' : 'status'}
        data-testid={hasResult ? 'runtime-version-result' : undefined}
      >
        <p className="agnes-runtime-version-state" data-state={tone}>
          <span className="agnes-doctor-dot" aria-hidden="true" />
          <span>{message}</span>
        </p>
        {hasResult && (checkError || check?.status !== 'same') && (
          <Button
            type="text"
            size="small"
            data-testid="runtime-version-repository"
            href={REPO}
            target="_blank"
            rel="noopener noreferrer"
          >
            {t('repository')} <span aria-hidden="true">↗</span>
          </Button>
        )}
      </div>
    </div>
  )
}
