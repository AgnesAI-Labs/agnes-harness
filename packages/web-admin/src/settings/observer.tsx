import type { AdminObservabilityResult, ObserverAdminSnapshot } from '@agnes/protocol/gen/app-server'
import {
  Banner,
  Button,
  ConfirmDialog,
  Select,
  type SessionOption,
  SessionPicker,
  SettingsBlock,
  SettingsItem,
  SettingsTag,
  useUiText,
} from '@agnes/web-ui'
import { useEffect, useRef, useState } from 'react'
import { jobsSessions } from './jobs-api.js'
import {
  type ObserverApi,
  type ObserverOperation,
  observerApi,
  observerConflict,
  observerFailure,
} from './observer-api.js'
import { type ObserverCardContext, OtlpCard, TrajectoryCard, UsageCard } from './observer-cards.js'
import { OBSERVER_NAMESPACE, observerCatalog, observerReasonKey } from './observer-locale.js'
import { observerHadSetup, observerOn, observerReady, observerSetup } from './observer-model.js'
import { useVisits } from './prompt-config.js'

type Sessions = { list(): Promise<SessionOption[]>; current(): string | undefined }
const browserApi = observerApi()
const browserSessions = jobsSessions()
/** The session the page was opened from, when the address names one. */
const openSession = () => new URL(window.location.href).searchParams.get('session') ?? undefined
const origins = ['restore', 'copy', 'import', 'fork'] as const

/**
 * The owner's Observer settings: an overview with setup and the session the per-session rows apply to,
 * then three independent cards (operator export, usage summaries, trajectory sharing). Every
 * permission, revision and receiver decision is the backend's; mutations carry the namespace and
 * revision last read, and a conflict re-reads them.
 */
export function ObserverPanel({
  api = browserApi,
  canSave = true,
  sessionId,
  sessions = browserSessions,
}: {
  api?: ObserverApi | undefined
  canSave?: boolean
  sessionId?: string | undefined
  sessions?: Sessions
}) {
  const { t, locale } = useUiText(OBSERVER_NAMESPACE, observerCatalog)
  const [snapshot, setSnapshot] = useState<ObserverAdminSnapshot>()
  const [legacy, setLegacy] = useState<AdminObservabilityResult>()
  const [busy, setBusy] = useState(true)
  const [failure, setFailure] = useState<string>()
  const [setupOpen, setSetupOpen] = useState(false)
  const [origin, setOrigin] = useState<(typeof origins)[number]>('restore')
  const open = () => sessionId ?? sessions.current() ?? openSession()
  const [selected, setSelected] = useState(open)
  const [options, setOptions] = useState<SessionOption[]>([])
  const [reads, setReads] = useState(0)
  const lifetime = useRef<AbortController>()
  const pending = useRef(false)
  const pendingReads = useRef(0)
  // The settings dialog keeps this page mounted while closed: each time it is shown again, follow the
  // session open now and read the owner state and the session list afresh.
  const [visible, visits] = useVisits()
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a new visit re-reads.
  useEffect(() => {
    if (!visits) return
    let live = true
    if (visits > 1) {
      const current = open()
      if (current) setSelected(current)
      setReads((value) => value + 1)
    }
    sessions
      .list()
      .then((list) => {
        if (live) setOptions(list)
      })
      // Without the list the open session (if any) is still offered.
      .catch(() => {})
    return () => {
      live = false
    }
  }, [sessions, visits])
  // biome-ignore lint/correctness/useExhaustiveDependencies: permission or session changes retire pending mutations; `reads` re-reads.
  useEffect(() => {
    const controller = new AbortController()
    lifetime.current = controller
    pending.current = false
    setBusy(true)
    let retry: ReturnType<typeof setTimeout> | undefined
    void api
      .call('get', selected ? { sessionId: selected } : {}, controller.signal)
      .then((value) => {
        if (controller.signal.aborted) return
        const next = value as ObserverAdminSnapshot
        // Another owner change (such as an export save) is still running: keep what is shown and read
        // again shortly, rather than flash every channel to unknown.
        const settling = next.state === 'unknown' && next.reason === 'observerMutationPending'
        if (settling && pendingReads.current++ < 20)
          retry = setTimeout(() => setReads((count) => count + 1), 500)
        else pendingReads.current = 0
        setSnapshot((previous) => (settling && previous && retry ? previous : next))
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setFailure(observerFailure(error))
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy(false)
      })
    return () => {
      controller.abort()
      clearTimeout(retry)
    }
  }, [api, selected, canSave, reads])
  async function run(operation: ObserverOperation, params: Record<string, unknown>) {
    const controller = lifetime.current
    if (pending.current || !controller || controller.signal.aborted) return
    pending.current = true
    setBusy(true)
    setFailure(undefined)
    try {
      const value = await api.call(operation, params, controller.signal)
      if (!controller.signal.aborted) setSnapshot(value as ObserverAdminSnapshot)
    } catch (error) {
      if (controller.signal.aborted) return
      const reason = observerFailure(error)
      setFailure(reason)
      // A stale namespace or revision: show the current settings so the next attempt uses them.
      if (observerConflict(reason)) setReads((value) => value + 1)
    } finally {
      pending.current = false
      if (!controller.signal.aborted) setBusy(false)
    }
  }
  const ready = observerReady(snapshot)
  const readOnly = !canSave || snapshot?.readOnly === true
  const setup = readOnly ? undefined : observerSetup(snapshot)
  const on = observerOn(snapshot)
  const c: ObserverCardContext = {
    t,
    locale,
    api,
    snapshot,
    sessionId: selected,
    canChange: !readOnly,
    canSave,
    busy,
    run: (operation, params) => void run(operation, params),
  }
  const choices =
    selected && !options.some((option) => option.id === selected)
      ? [{ id: selected, title: t('thisSession'), workspace: '', createdAt: '' }, ...options]
      : options
  return (
    <div ref={visible} className="agnes-settings-stack" data-testid="observer-settings">
      {failure && (
        <Banner tone="error" role="status" data-testid="observer-failure">
          {t(observerReasonKey(failure))}
        </Banner>
      )}
      {snapshot?.telemetryDisabled && <Banner tone="info">{t('override')}</Banner>}
      {snapshot?.restartRequired && <Banner tone="warning">{t('restart')}</Banner>}
      <SettingsBlock
        label={t('observer')}
        data-testid="observer-overview"
        aria-busy={busy}
        state={busy && !snapshot ? 'loading' : undefined}
        actions={
          <Button
            size="small"
            data-testid="observer-refresh"
            disabled={busy}
            onClick={() => setReads((n) => n + 1)}
          >
            {t('refresh')}
          </Button>
        }
      >
        <SettingsItem
          label={t('status')}
          description={
            readOnly
              ? t('readOnly')
              : snapshot?.state === 'unknown' && snapshot.reason === 'observerMutationPending'
                ? t('pendingChange')
                : t('observerHelp')
          }
        >
          <SettingsTag tone={on ? 'ok' : 'muted'} data-testid="observer-state" data-state={on ? 'on' : 'off'}>
            {t(on ? 'on' : 'off')}
          </SettingsTag>
        </SettingsItem>
        {setup && (
          <SettingsItem
            label={t('setupRow')}
            description={t(observerHadSetup(snapshot) ? 'setupHelpAgain' : 'setupHelp')}
          >
            <Button
              size="small"
              data-testid="observer-setup"
              disabled={busy}
              onClick={() => setSetupOpen(true)}
            >
              {t('setup')}
            </Button>
          </SettingsItem>
        )}
        <SettingsItem label={t('session')} description={t('sessionHelp')}>
          <SessionPicker
            testId="observer-session"
            label={t('session')}
            locale={locale}
            sessions={choices}
            value={selected}
            disabled={!choices.length}
            onChange={setSelected}
          />
        </SettingsItem>
        {ready?.canEnrollContinuation && !readOnly && selected && (
          <SettingsItem label={t('continuation')} description={t('continuationHelp')}>
            <Select<(typeof origins)[number]>
              aria-label={t('reason')}
              value={origin}
              disabled={busy}
              onChange={setOrigin}
              options={origins.map((value) => ({ value, label: t(value) }))}
            />
            <Button
              size="small"
              disabled={busy}
              onClick={() =>
                void run('enrollContinuation', {
                  expectedPolicyNamespaceId: ready.policyNamespaceId,
                  expectedPolicyRevision: ready.revision,
                  sessionId: selected,
                  reason: origin,
                })
              }
            >
              {t('enroll')}
            </Button>
          </SettingsItem>
        )}
      </SettingsBlock>
      <OtlpCard
        c={c}
        legacy={legacy}
        onLegacy={(value) => {
          // A saved export change moves the owner's channel state: read it again.
          if (legacy && JSON.stringify(legacy.settings) !== JSON.stringify(value.settings))
            setReads((n) => n + 1)
          setLegacy(value)
        }}
      />
      <UsageCard c={c} />
      <TrajectoryCard c={c} />
      <ConfirmDialog
        open={setupOpen}
        title={t('setupTitle')}
        busy={busy}
        confirmLabel={t('setup')}
        testIds={{ confirm: 'observer-setup-confirm', cancel: 'observer-setup-cancel' }}
        onCancel={() => setSetupOpen(false)}
        onConfirm={() => {
          const precondition = snapshot && 'precondition' in snapshot ? snapshot.precondition : undefined
          setSetupOpen(false)
          if (!precondition || !setup) return
          void run(
            'enrollPolicy',
            setup === 'first'
              ? { mode: 'firstSetup', precondition }
              : { mode: 'newNamespace', precondition, abandonPreviousObserverPermissions: true },
          )
        }}
      >
        <p>{t('setupBody')}</p>
      </ConfirmDialog>
    </div>
  )
}
