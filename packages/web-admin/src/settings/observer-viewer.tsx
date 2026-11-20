import type { ObserverUsageLocalStatus, ObserverUsagePageResult } from '@agnes/protocol/gen/app-server'
import {
  Banner,
  Button,
  ConfirmDialog,
  SettingsBlock,
  SettingsCode,
  SettingsItem,
  SettingsState,
  SettingsTag,
  useUiText,
} from '@agnes/web-ui'
import { useEffect, useRef, useState } from 'react'
import { type ObserverApi, observerFailure } from './observer-api.js'
import { OBSERVER_NAMESPACE, observerCatalog, observerReasonKey } from './observer-locale.js'
import { localRecordsStatus, recordBytes } from './observer-model.js'

/**
 * One session's stored usage records: whole canonical UTF-8 + LF records exactly as the daemon stored
 * them, at most 100 records or 1 MiB a page, rendered as text. Rebuild and discard carry the status
 * revision the page last read; the daemon refuses a stale one.
 */
export function UsageRecords({
  api,
  sessionId,
  canChange,
}: {
  api: ObserverApi
  sessionId: string
  canChange: boolean
}) {
  const { t } = useUiText(OBSERVER_NAMESPACE, observerCatalog)
  const [page, setPage] = useState<ObserverUsagePageResult>()
  const [status, setStatus] = useState<ObserverUsageLocalStatus>()
  const [cursor, setCursor] = useState<string>()
  const [reads, setReads] = useState(0)
  const [busy, setBusy] = useState(true)
  const [failure, setFailure] = useState<string>()
  const [confirm, setConfirm] = useState<'rebuild' | 'discard'>()
  const lifetime = useRef<AbortController>()
  // biome-ignore lint/correctness/useExhaustiveDependencies: `reads` asks for the same page again.
  useEffect(() => {
    const controller = new AbortController()
    lifetime.current = controller
    setBusy(true)
    void api
      .call('usagePage', { sessionId, limit: 100, ...(cursor ? { cursor } : {}) }, controller.signal)
      .then((value) => {
        if (controller.signal.aborted) return
        const result = value as ObserverUsagePageResult
        setPage(result)
        setStatus(result.status)
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setFailure(observerFailure(error))
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy(false)
      })
    return () => controller.abort()
  }, [api, sessionId, cursor, reads])
  async function change(operation: 'rebuild' | 'discard') {
    const controller = lifetime.current
    if (!status || !controller || busy) return
    setBusy(true)
    setFailure(undefined)
    try {
      const value = await api.call(
        operation,
        { sessionId, expectedRevision: status.revision },
        controller.signal,
      )
      if (controller.signal.aborted) return
      setStatus(value as ObserverUsageLocalStatus)
    } catch (error) {
      // A stale revision or a refusal re-reads the page below, so the next attempt uses its revision.
      if (!controller.signal.aborted) setFailure(observerFailure(error))
    } finally {
      if (!controller.signal.aborted) {
        setConfirm(undefined)
        setCursor(undefined)
        setReads((value) => value + 1)
      }
    }
  }
  const shown = localRecordsStatus(status)
  const text = page?.records.join('') ?? ''
  return (
    <>
      {failure && (
        <Banner tone="error" role="status" data-testid="observer-records-failure">
          {t(observerReasonKey(failure))}
        </Banner>
      )}
      <SettingsBlock
        label={t('records')}
        aria-busy={busy}
        data-testid="observer-records-status"
        state={busy && !page ? 'loading' : undefined}
        actions={
          <>
            <Button
              size="small"
              data-testid="observer-records-refresh"
              disabled={busy}
              onClick={() => {
                setFailure(undefined)
                setReads((value) => value + 1)
              }}
            >
              {t('refresh')}
            </Button>
            {canChange && (
              <>
                <Button
                  size="small"
                  data-testid="observer-rebuild"
                  disabled={busy || !status}
                  onClick={() => setConfirm('rebuild')}
                >
                  {t('rebuild')}
                </Button>
                <Button
                  size="small"
                  data-testid="observer-discard"
                  disabled={busy || !status || status.state === 'discarded'}
                  onClick={() => setConfirm('discard')}
                >
                  {t('discard')}
                </Button>
              </>
            )}
          </>
        }
      >
        {shown && status && (
          <SettingsItem
            label={t('status')}
            description={shown.reason ? t(observerReasonKey(shown.reason)) : t('viewerHelp')}
          >
            <SettingsTag tone={shown.tone} data-testid="observer-records-state" data-state={shown.key}>
              {t(shown.key)}
            </SettingsTag>
            <span className="agnes-settings-value">{t('revision', { revision: status.revision })}</span>
          </SettingsItem>
        )}
        {page && (
          <SettingsItem
            label={t('recordsLabel')}
            description={t('pageSummary', { count: page.records.length, bytes: recordBytes(page.records) })}
            data-testid="observer-records-summary"
          >
            {cursor && (
              <Button size="small" disabled={busy} onClick={() => setCursor(undefined)}>
                {t('firstPage')}
              </Button>
            )}
            {page.cursor && (
              <Button
                size="small"
                data-testid="observer-records-next"
                disabled={busy}
                onClick={() => setCursor(page.cursor)}
              >
                {t('nextPage')}
              </Button>
            )}
          </SettingsItem>
        )}
      </SettingsBlock>
      {page &&
        (page.records.length ? (
          // React renders the stored bytes as text: never markup, and nothing is reformatted.
          <SettingsCode
            label={t('recordsLabel')}
            copy={text}
            data-testid="observer-records"
            translate="no"
            dir="ltr"
          >
            {text}
          </SettingsCode>
        ) : (
          <SettingsState tone="empty" data-testid="observer-records-empty">
            {t('empty')}
          </SettingsState>
        ))}
      <ConfirmDialog
        open={!!confirm}
        title={t(confirm === 'discard' ? 'discardTitle' : 'rebuildTitle')}
        destructive={confirm === 'discard'}
        busy={busy}
        confirmLabel={t(confirm === 'discard' ? 'discard' : 'rebuild')}
        testIds={{ confirm: 'observer-records-confirm', cancel: 'observer-records-cancel' }}
        onCancel={() => setConfirm(undefined)}
        onConfirm={() => {
          if (confirm) void change(confirm)
        }}
      >
        <p>{t(confirm === 'discard' ? 'discardBody' : 'rebuildBody')}</p>
      </ConfirmDialog>
    </>
  )
}
