import { Button, useUiText } from '@agnes/web-ui'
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

/** One full-width row inside the diagnostics card; its owner supplies the shared check action. */
export function VersionCheck({ state }: { state: VersionCheckState }) {
  const { t } = useUiText('@agnes/web/runtime-version', versionCatalog)
  const { snapshot, check, readError, checkError, busy } = state
  const build = snapshot?.build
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
