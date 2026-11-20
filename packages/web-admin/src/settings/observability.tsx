import type { AdminObservabilityResult, ObservabilitySettings } from '@agnes/protocol/gen/app-server'
import {
  Banner,
  Button,
  Field,
  fallbackT,
  IconButton,
  reportSuccess,
  SettingsBlock,
  SettingsChoice,
  SettingsDrill,
  SettingsGroup,
  SettingsInput,
  SettingsItem,
  SettingsPresetSelect,
  SettingsTag,
  StateSwitch,
  secondPresets,
  trackPageRequest,
  useAutosave,
  useUiText,
} from '@agnes/web-ui'
import { useEffect, useRef, useState } from 'react'
import { captureRequest } from './async-request.js'
import { observabilityRequest } from './observability-api.js'
import { observabilityCatalog } from './observability-locale.js'

const DEFAULTS = {
  batchSize: 512,
  batchMs: 5000,
  queueSize: 1024,
  timeoutMs: 3000,
  shutdownPolicy: 'flush',
} as const
/**
 * The daemon owner refuses, rather than queues, a change made while another owner change runs (such as
 * the Observer's first pass after export is enabled). That refusal is transient: try again shortly.
 */
async function settled<T>(send: () => Promise<T>, request: { isCurrent(): boolean }): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await send()
    } catch (error) {
      const reason = (error as { reason?: unknown }).reason
      if (reason !== 'observerMutationPending' || attempt >= 10 || !request.isCurrent()) throw error
      await new Promise((resolve) => setTimeout(resolve, 300))
    }
  }
}
const sameSettings = (a: ObservabilitySettings, b: ObservabilitySettings) =>
  JSON.stringify(a) === JSON.stringify(b)
type Health = AdminObservabilityResult['health']
const healthTone = (status: Health['status'] | undefined) =>
  status === 'ok' ? 'ok' : status === 'backoff' || status === 'rejected' ? 'warn' : 'muted'

/**
 * OTLP export under Integrations: one row with its state; its subpage switches export on, sets the collector,
 * header secret references (one row each), the content policy and, one level deeper, the batch and
 * delivery limits. Every change saves itself; the status below can test the collector.
 */
export function ObservabilityPanel({
  canSave = true,
  ownerReady = true,
  ownerEnabled = true,
  onSnapshot,
}: {
  canSave?: boolean
  ownerReady?: boolean
  /** Whether the owner policy has operator export on; saved settings alone export nothing. */
  ownerEnabled?: boolean
  /** Each settings and health read, for a summary shown outside this form. */
  onSnapshot?: ((value: AdminObservabilityResult) => void) | undefined
}) {
  // Permission changes start a new autosave owner as well as a new read lifetime.
  return (
    <ObservabilitySettingsPanel
      key={`${canSave}:${ownerReady}`}
      canSave={canSave}
      canEnable={ownerReady}
      ownerEnabled={ownerEnabled}
      onSnapshot={onSnapshot}
    />
  )
}

function ObservabilitySettingsPanel({
  canSave,
  canEnable,
  ownerEnabled,
  onSnapshot,
}: {
  canSave: boolean
  canEnable: boolean
  ownerEnabled: boolean
  onSnapshot?: ((value: AdminObservabilityResult) => void) | undefined
}) {
  const { t } = useUiText('@agnes/web/observability', observabilityCatalog)
  const lifetime = useRef<AbortController | undefined>(undefined)
  const [snapshot, setSnapshot] = useState<AdminObservabilityResult>()
  const report = useRef(onSnapshot)
  report.current = onSnapshot
  useEffect(() => {
    if (snapshot) report.current?.(snapshot)
  }, [snapshot])
  const [busy, setBusy] = useState(true)
  const [readFailed, setReadFailed] = useState(false)
  const [notice, setNotice] = useState<'' | 'ok' | 'failed' | 'testUnavailable'>('')
  const [header, setHeader] = useState({ name: '', env: '' })
  const [headerErrors, setHeaderErrors] = useState(false)
  // biome-ignore lint/correctness/useExhaustiveDependencies: scope changes retire pending callbacks and reset their UI state.
  useEffect(() => {
    const abort = new AbortController()
    lifetime.current = abort
    setBusy(true)
    void trackPageRequest(observabilityRequest({}, abort.signal))
      .then((value) => {
        if (!abort.signal.aborted) setSnapshot(value)
      })
      .catch(() => {
        if (!abort.signal.aborted) setReadFailed(true)
      })
      .finally(() => {
        if (!abort.signal.aborted) setBusy(false)
      })
    return () => abort.abort()
  }, [canSave, canEnable])
  const settings = useAutosave<ObservabilitySettings>({
    resourceKey: 'settings:observability',
    onSaved: () => reportSuccess('settings:observability', fallbackT('ui.settingsSaved')),
    stored: snapshot?.settings,
    equal: sameSettings,
    save: async (next) => {
      if (!canSave || (next.enabled && !canEnable)) throw new Error('Exporter settings unavailable')
      const request = captureRequest(lifetime)
      if (!request.isCurrent()) return
      const value = await settled(() => observabilityRequest({ settings: next }, request.signal), request)
      if (request.isCurrent()) setSnapshot(value)
    },
  })
  async function request(action: 'test' | 'refresh') {
    if (busy) return
    const request = captureRequest(lifetime)
    setBusy(true)
    setNotice('')
    try {
      const input = action === 'refresh' || !settings.value ? {} : { settings: settings.value, test: true }
      const value = await settled(() => observabilityRequest(input, request.signal), request)
      if (!request.isCurrent()) return
      setSnapshot(value)
      if (action === 'test')
        setNotice(value.connection === 'ok' ? 'ok' : value.connection === 'failed' ? 'failed' : '')
    } catch (error) {
      // A daemon owner without a synthetic probe refuses the test: say so instead of blaming the collector.
      const reason = (error as { reason?: unknown }).reason
      if (request.isCurrent())
        setNotice(action === 'test' && reason === 'observerPolicyUnavailable' ? 'testUnavailable' : 'failed')
    } finally {
      if (request.isCurrent()) setBusy(false)
    }
  }
  const value = settings.value ?? { enabled: false }
  const writeLocked = !canSave || !snapshot
  const locked = writeLocked || (!canEnable && value.enabled)
  const edit = (patch: Partial<ObservabilitySettings>, when: 'now' | 'idle' = 'now') => {
    const next = { ...value, ...patch }
    if (!next.endpoint) delete next.endpoint
    if (!canSave || (next.enabled && !canEnable)) return
    settings.set(next, when)
  }
  type Headers = Record<string, { secretRef: string }>
  // Saved settings that the owner policy has not turned on export nothing; never show them as healthy.
  const active = value.enabled && ownerEnabled
  const headers = Object.entries((value.headers ?? {}) as Headers)
  const health = snapshot?.health
  const statusText = (status: Health['status'] | undefined) =>
    status ? t(status === 'ok' ? 'healthy' : status) : t('never')
  const seconds = secondPresets([1, 5, 10, 30], (count) => t('seconds', { count }))
  const addHeader = () => {
    const name = header.name.trim().toLowerCase()
    const env = header.env.trim().replace(/^env:/, '')
    if (!/^[a-z0-9!#$%&'*+.^_`|~-]+$/.test(name) || !/^[A-Z_][A-Z0-9_]*$/.test(env)) {
      setHeaderErrors(true)
      document
        .querySelector<HTMLElement>(
          !/^[a-z0-9!#$%&'*+.^_`|~-]+$/.test(name)
            ? '[data-testid="otlp-header-name"]'
            : '[data-testid="otlp-header-env"]',
        )
        ?.focus()
      return
    }
    setHeaderErrors(false)
    edit({ headers: { ...(value.headers ?? {}), [name]: { secretRef: `env:${env}` } } })
    setHeader({ name: '', env: '' })
  }
  return (
    <SettingsDrill
      id="otlp"
      data-testid="otlp-settings"
      label={t('row')}
      title={t('title')}
      description={t('help')}
      value={
        snapshot ? (
          <SettingsTag tone={active ? healthTone(health?.status) : 'muted'} data-testid="otlp-state">
            {active ? statusText(health?.status) : value.enabled ? t('inactive') : t('disabled')}
          </SettingsTag>
        ) : undefined
      }
    >
      <SettingsBlock
        aria-busy={busy || settings.busy}
        failed={settings.failed}
        onRetry={settings.retry}
        state={readFailed ? 'error' : busy && !snapshot ? 'loading' : undefined}
      >
        <SettingsItem label={t('enabled')}>
          <StateSwitch
            id="otlp-enabled"
            testId="otlp-enabled"
            label={t('enabled')}
            checked={value.enabled}
            disabled={writeLocked || (!value.enabled && !canEnable)}
            onToggle={(enabled) => edit({ enabled })}
          />
        </SettingsItem>
        <SettingsItem label={t('endpoint')}>
          <SettingsInput
            id="otlp-endpoint"
            data-testid="otlp-endpoint"
            className="agnes-settings-wide"
            aria-label={t('endpoint')}
            placeholder="https://collector.example.com"
            disabled={locked}
            value={value.endpoint ?? ''}
            onChange={(event) => edit({ endpoint: event.target.value }, 'idle')}
            onBlur={settings.flush}
          />
        </SettingsItem>
        <SettingsItem label={t('headers')} description={t('headerHint')} data-testid="otlp-headers">
          <span className="agnes-settings-toolbar-row">
            <Field
              label={t('headerName')}
              error={
                headerErrors && !/^[a-z0-9!#$%&'*+.^_`|~-]+$/.test(header.name.trim().toLowerCase())
                  ? t('headerNameError')
                  : undefined
              }
            >
              <SettingsInput
                aria-label={t('headerName')}
                placeholder={t('headerName')}
                data-testid="otlp-header-name"
                disabled={locked}
                value={header.name}
                onChange={(event) => setHeader({ ...header, name: event.target.value })}
              />
            </Field>
            <Field
              label={t('headerEnv')}
              error={
                headerErrors && !/^[A-Z_][A-Z0-9_]*$/.test(header.env.trim().replace(/^env:/, ''))
                  ? t('headerEnvError')
                  : undefined
              }
            >
              <SettingsInput
                aria-label={t('headerEnv')}
                placeholder={t('headerEnvExample')}
                data-testid="otlp-header-env"
                disabled={locked}
                value={header.env}
                onChange={(event) => setHeader({ ...header, env: event.target.value })}
              />
            </Field>
            <Button size="small" data-testid="otlp-header-add" disabled={locked} onClick={addHeader}>
              {t('add')}
            </Button>
          </span>
        </SettingsItem>
        {headers.map(([name, ref]) => (
          <SettingsItem
            key={name}
            label={<code>{name}</code>}
            description={ref.secretRef}
            data-testid="otlp-header"
          >
            <IconButton
              name="trash-2"
              label={t('removeHeader', { name })}
              disabled={locked}
              onClick={() => {
                const next: Headers = { ...((value.headers ?? {}) as Headers) }
                delete next[name]
                edit({ headers: next })
              }}
            />
          </SettingsItem>
        ))}
        <SettingsItem label={t('redaction')}>
          <SettingsGroup
            role="radiogroup"
            aria-label={t('redaction')}
            data-testid="otlp-redaction"
            className="agnes-settings-choices"
          >
            <SettingsChoice
              type="radio"
              name="otlp-redaction"
              value="metadata"
              label={t('metadata')}
              checked={(value.redaction ?? 'metadata') === 'metadata'}
              disabled={locked}
              onChange={() => edit({ redaction: 'metadata' })}
            />
            <SettingsChoice
              type="radio"
              name="otlp-redaction"
              value="content"
              label={t('content')}
              checked={(value.redaction ?? 'metadata') === 'content'}
              disabled={locked}
              onChange={() => edit({ redaction: 'content' })}
            />
          </SettingsGroup>
        </SettingsItem>
        <SettingsItem label={t('scopeLabel')}>
          <span className="agnes-settings-value">{t('scope')}</span>
        </SettingsItem>
        <SettingsDrill
          id="otlp-limits"
          data-testid="otlp-limits"
          label={t('limits')}
          value={
            (['batchSize', 'batchMs', 'queueSize', 'timeoutMs', 'shutdownPolicy'] as const).some(
              (key) => value[key] !== undefined && value[key] !== DEFAULTS[key],
            )
              ? t('customized')
              : t('defaults')
          }
        >
          <SettingsBlock failed={settings.failed} onRetry={settings.retry}>
            {(['batchSize', 'queueSize'] as const).map((key) => (
              <SettingsItem key={key} label={t(key)}>
                <SettingsInput
                  id={`otlp-${key}`}
                  data-testid={`otlp-${key}`}
                  type="number"
                  min={1}
                  max={16384}
                  className="agnes-settings-number"
                  aria-label={t(key)}
                  disabled={locked}
                  value={value[key] ?? DEFAULTS[key]}
                  onChange={(event) => {
                    const next = Number(event.target.value)
                    if (Number.isInteger(next) && next >= 1 && next <= 16384) edit({ [key]: next }, 'idle')
                  }}
                  onBlur={settings.flush}
                />
              </SettingsItem>
            ))}
            {(['batchMs', 'timeoutMs'] as const).map((key) => (
              <SettingsItem key={key} label={t(key)}>
                <SettingsPresetSelect
                  id={`otlp-${key}`}
                  data-testid={`otlp-${key}`}
                  label={t(key)}
                  defaultLabel={t('defaultSeconds', { count: DEFAULTS[key] / 1000 })}
                  disabled={locked}
                  value={value[key] === DEFAULTS[key] ? undefined : value[key]}
                  presets={seconds}
                  unit={t('secondUnit')}
                  scale={1000}
                  onChange={(next) => {
                    const rest = { ...value }
                    if (next === undefined) delete rest[key]
                    settings.set(next === undefined ? rest : { ...rest, [key]: next })
                  }}
                />
              </SettingsItem>
            ))}
            <SettingsItem label={t('shutdown')}>
              <SettingsGroup
                role="radiogroup"
                aria-label={t('shutdown')}
                data-testid="otlp-shutdown"
                className="agnes-settings-choices"
              >
                <SettingsChoice
                  type="radio"
                  name="otlp-shutdown"
                  value="flush"
                  label={t('flush')}
                  checked={(value.shutdownPolicy ?? 'flush') === 'flush'}
                  disabled={locked}
                  onChange={() => edit({ shutdownPolicy: 'flush' })}
                />
                <SettingsChoice
                  type="radio"
                  name="otlp-shutdown"
                  value="discard"
                  label={t('discard')}
                  checked={(value.shutdownPolicy ?? 'flush') === 'discard'}
                  disabled={locked}
                  onChange={() => edit({ shutdownPolicy: 'discard' })}
                />
              </SettingsGroup>
            </SettingsItem>
          </SettingsBlock>
        </SettingsDrill>
      </SettingsBlock>
      {snapshot && value.enabled && !ownerEnabled && (
        <Banner tone="warning" data-testid="otlp-inactive">
          {t('inactiveHelp')}
        </Banner>
      )}
      {value.redaction === 'content' && (
        <Banner tone="warning" data-testid="otlp-privacy">
          {t('privacy')}
        </Banner>
      )}
      {notice && (
        <Banner
          tone={notice === 'ok' ? 'info' : notice === 'testUnavailable' ? 'warning' : 'error'}
          role="status"
          data-testid="otlp-notice"
        >
          {t(notice)}
        </Banner>
      )}
      <SettingsBlock
        label={t('statusGroup')}
        actions={
          <>
            <Button
              size="small"
              data-testid="otlp-test"
              disabled={
                busy ||
                !canSave ||
                !canEnable ||
                !(value.endpoint || (value.tracesEndpoint && value.metricsEndpoint && value.logsEndpoint))
              }
              onClick={() => void request('test')}
            >
              {t('test')}
            </Button>
            <Button
              size="small"
              data-testid="otlp-refresh"
              disabled={busy}
              onClick={() => void request('refresh')}
            >
              {t('refresh')}
            </Button>
          </>
        }
      >
        <SettingsItem label={t('status')}>
          <span className="agnes-settings-value" data-testid="otlp-health">
            {statusText(health?.status)}
          </span>
        </SettingsItem>
        <SettingsItem label={t('last')}>
          <span className="agnes-settings-value" data-testid="otlp-last">
            {health?.lastExportAt ?? t('never')}
          </span>
        </SettingsItem>
        <SettingsItem label={t('counts')}>
          <span className="agnes-settings-value" data-testid="otlp-drops">
            {t('countsValue', {
              queued: health?.queued ?? 0,
              dropped: health?.dropped ?? 0,
              failures: health?.failures ?? 0,
            })}
          </span>
        </SettingsItem>
        <SettingsItem label={t('worker')}>
          <span className="agnes-settings-value" data-testid="otlp-worker">
            {snapshot?.workerHealth
              ? `${statusText(snapshot.workerHealth.status)} · ${t('countsValue', {
                  queued: snapshot.workerHealth.queued,
                  dropped: snapshot.workerHealth.dropped,
                  failures: snapshot.workerHealth.failures,
                })}`
              : t(snapshot?.workerState === 'unavailable' ? 'workerUnavailable' : 'workerIdle')}
          </span>
        </SettingsItem>
      </SettingsBlock>
    </SettingsDrill>
  )
}
