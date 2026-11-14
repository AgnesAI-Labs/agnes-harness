import type {
  ObserverAdminSnapshot,
  ObserverUsageLocalStatus,
  ObserverUsagePageResult,
} from '@agnes/protocol/gen/app-server'
import {
  Banner,
  Button,
  Field,
  Select,
  SettingsBlock,
  SettingsChoice,
  SettingsInput,
  SettingsItem,
  StateSwitch,
  useUiText,
} from '@agnes/web-ui'
import { useEffect, useRef, useState } from 'react'
import { ObservabilityPanel } from './observability.js'
import { type ObserverApi, observerApi } from './observer-api.js'
import { observerCatalog } from './observer-locale.js'

const browserApi = observerApi()
/** Independent channel controls. The backend supplies every permission and revision decision. */
export function ObserverPanel({
  api = browserApi,
  canSave = true,
  sessionId,
}: {
  api?: ObserverApi | undefined
  canSave?: boolean
  sessionId?: string | undefined
}) {
  const { t } = useUiText('@agnes/web/observer', observerCatalog)
  const [snapshot, setSnapshot] = useState<ObserverAdminSnapshot>()
  const [busy, setBusy] = useState(false),
    [failed, setFailed] = useState(false),
    [abandon, setAbandon] = useState(false)
  const [destinations, setDestinations] = useState({ usage: '', trajectory: '' })
  const [page, setPage] = useState<ObserverUsagePageResult>(),
    [localStatus, setLocalStatus] = useState<ObserverUsageLocalStatus>()
  const [origin, setOrigin] = useState<'restore' | 'copy' | 'import' | 'fork'>('restore')
  const lifetime = useRef<AbortController>()
  const pending = useRef(false)
  // biome-ignore lint/correctness/useExhaustiveDependencies: permission changes retire pending mutations and refresh backend flags.
  useEffect(() => {
    const controller = new AbortController()
    lifetime.current = controller
    setBusy(true)
    setPage(undefined)
    setLocalStatus(undefined)
    setAbandon(false)
    void api
      .call('get', sessionId ? { sessionId } : {}, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) {
          setSnapshot(result as ObserverAdminSnapshot)
          setFailed(false)
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true)
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy(false)
      })
    return () => controller.abort()
  }, [api, sessionId, canSave])
  const ready = snapshot?.state === 'ready' ? snapshot : undefined
  const locked = busy || !canSave || snapshot?.readOnly === true
  const cas = ready
    ? { expectedPolicyNamespaceId: ready.policyNamespaceId, expectedPolicyRevision: ready.revision }
    : undefined
  async function run(operation: string, params: unknown) {
    if (pending.current) return
    const controller = lifetime.current
    if (!controller || controller.signal.aborted) return
    pending.current = true
    setBusy(true)
    setFailed(false)
    try {
      const value = await api.call(operation, params, controller.signal)
      if (controller.signal.aborted) return
      if (operation === 'usagePage') {
        const result = value as ObserverUsagePageResult
        setPage(result)
        setLocalStatus(result.status)
      } else if (operation === 'rebuild' || operation === 'discard') {
        setLocalStatus(value as ObserverUsageLocalStatus)
        setPage(undefined)
      } else {
        setSnapshot(value as ObserverAdminSnapshot)
        setAbandon(false)
      }
    } catch {
      if (!controller.signal.aborted) setFailed(true)
    } finally {
      pending.current = false
      if (!controller.signal.aborted) setBusy(false)
    }
  }
  return (
    <>
      {failed && (
        <Banner tone="error" role="status">
          {t('failed')}
        </Banner>
      )}
      {snapshot?.telemetryDisabled && <Banner tone="warning">{t('override')}</Banner>}
      {snapshot?.restartRequired && <Banner tone="warning">{t('restart')}</Banner>}
      {snapshot && !ready && (
        <SettingsBlock label={t(snapshot.state)}>
          {'canFirstSetup' in snapshot && snapshot.canFirstSetup && snapshot.precondition && (
            <Button
              disabled={locked}
              onClick={() =>
                void run('enrollPolicy', { mode: 'firstSetup', precondition: snapshot.precondition })
              }
            >
              {t('setup')}
            </Button>
          )}
        </SettingsBlock>
      )}
      {snapshot?.canNewNamespace && snapshot.precondition && (
        <SettingsBlock>
          <SettingsChoice
            data-testid="observer-abandon"
            type="checkbox"
            label={t('abandon')}
            checked={abandon}
            disabled={locked}
            onChange={(event) => setAbandon(event.target.checked)}
          />
          <Button
            data-testid="observer-reset"
            disabled={locked || !abandon}
            onClick={() =>
              void run('enrollPolicy', {
                mode: 'newNamespace',
                precondition: snapshot.precondition,
                abandonPreviousObserverPermissions: true,
              })
            }
          >
            {t('reset')}
          </Button>
        </SettingsBlock>
      )}
      <SettingsBlock label={t('otlp')} data-observer-card="otlp">
        <ObservabilityPanel canSave={canSave && !snapshot?.readOnly} ownerReady={!!ready} />
      </SettingsBlock>
      {(['usage', 'trajectory'] as const).map((channel) => {
        const state = ready?.channels[channel]
        return (
          <SettingsBlock key={channel} label={t(channel)} data-observer-card={channel}>
            <SettingsItem label={t(channel)}>
              <span data-testid={`observer-${channel}-state`}>{t(state?.state ?? 'denied')}</span>
              <StateSwitch
                testId={`observer-${channel}-toggle`}
                label={t(state?.enabled ? 'disabled' : 'enabled')}
                checked={state?.enabled ?? false}
                disabled={locked || !state?.canConfigure}
                onToggle={(enabled) => {
                  if (cas)
                    void run('configure', {
                      ...cas,
                      channel,
                      enabled,
                      ...(state?.destinationId ? { destinationId: state.destinationId } : {}),
                    })
                }}
              />
            </SettingsItem>
            {state?.reason && <p role="status">{t(state.reason)}</p>}
            {state?.endpointHost && (
              <SettingsItem label={t('destination')}>{state.endpointHost}</SettingsItem>
            )}
            <Field label={t('destination')}>
              <SettingsInput
                aria-label={`${t(channel)} ${t('destination')}`}
                maxLength={256}
                value={destinations[channel]}
                disabled={locked || !state?.canConfigure}
                onChange={(event) => setDestinations((old) => ({ ...old, [channel]: event.target.value }))}
              />
            </Field>
            <Button
              disabled={locked || !state?.canConfigure || !destinations[channel]}
              onClick={() => {
                if (cas && state)
                  void run('configure', {
                    ...cas,
                    channel,
                    enabled: state.enabled,
                    destinationId: destinations[channel],
                  })
              }}
            >
              {t('apply')}
            </Button>
            {sessionId && (
              <>
                <Button
                  disabled={locked || !state?.canActivate || !state.destinationId}
                  onClick={() => {
                    if (cas && state?.destinationId)
                      void run('activate', { ...cas, sessionId, channel, destinationId: state.destinationId })
                  }}
                >
                  {t('activate')}
                </Button>
                <Button
                  disabled={locked || !state?.canRevoke || !state.destinationId}
                  onClick={() => {
                    if (cas && state?.destinationId)
                      void run('revoke', { ...cas, sessionId, channel, destinationId: state.destinationId })
                  }}
                >
                  {t('revoke')}
                </Button>
              </>
            )}
            {channel === 'usage' && sessionId && (
              <>
                <Button
                  data-testid="observer-view"
                  disabled={busy}
                  onClick={() => void run('usagePage', { sessionId, limit: 64 })}
                >
                  {t('view')}
                </Button>
                <Button
                  data-testid="observer-rebuild"
                  disabled={locked || !localStatus}
                  onClick={() => {
                    if (localStatus)
                      void run('rebuild', { sessionId, expectedRevision: localStatus.revision })
                  }}
                >
                  {t('rebuild')}
                </Button>
                <Button
                  disabled={locked || !localStatus}
                  onClick={() => {
                    if (localStatus)
                      void run('discard', { sessionId, expectedRevision: localStatus.revision })
                  }}
                >
                  {t('discard')}
                </Button>
                {localStatus && (
                  <p role="status">{t(localStatus.state === 'outOfScope' ? 'denied' : localStatus.state)}</p>
                )}
                {page && (
                  <section aria-label={t('records')}>
                    <pre data-testid="observer-whole-records">{page.records.join('')}</pre>
                  </section>
                )}
                {page?.cursor && (
                  <Button
                    disabled={busy}
                    onClick={() => void run('usagePage', { sessionId, limit: 64, cursor: page.cursor })}
                  >
                    {t('more')}
                  </Button>
                )}
              </>
            )}
          </SettingsBlock>
        )
      })}
      {!sessionId && <p>{t('noSession')}</p>}
      {sessionId && (
        <SettingsBlock label={t('continuation')}>
          <Field label={t('reason')}>
            <Select<typeof origin>
              aria-label={t('reason')}
              value={origin}
              disabled={locked || !ready?.canEnrollContinuation}
              onChange={(value) => setOrigin(value)}
              options={(['restore', 'copy', 'import', 'fork'] as const).map((reason) => ({
                value: reason,
                label: t(reason),
              }))}
            />
          </Field>
          <Button
            disabled={locked || !ready?.canEnrollContinuation}
            onClick={() => {
              if (cas) void run('enrollContinuation', { ...cas, sessionId, reason: origin })
            }}
          >
            {t('continuation')}
          </Button>
        </SettingsBlock>
      )}
      <Button disabled={busy} onClick={() => void run('get', sessionId ? { sessionId } : {})}>
        {t('refresh')}
      </Button>
    </>
  )
}
