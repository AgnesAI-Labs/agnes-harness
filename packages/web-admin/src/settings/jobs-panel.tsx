import {
  Banner,
  Button,
  Dialog,
  EmptyState,
  Field,
  Icon,
  IconButton,
  ListRow,
  Menu,
  SessionPicker,
  SettingsCode,
  SettingsDetails,
  SettingsPageDescription,
  SettingsState,
  SettingsToolbar,
  Tag,
  useUiText,
} from '@agnes/web-ui'
import { useEffect, useState, useSyncExternalStore } from 'react'
import { captureRequest, useRequestScope } from './async-request.js'
import type { JobsSessionSource, JobsSnapshot, sessionJobsApi } from './jobs-api.js'
import { JOBS_NAMESPACE, jobsCatalog } from './jobs-locales.js'
import { jobsBindings } from './jobs-source.js'
import { useSettingsOverlay } from './overlay.js'
import { useJobsSessions } from './use-jobs-sessions.js'

type JobsPanelProps = {
  api?: ReturnType<typeof sessionJobsApi>
  sessions?: JobsSessionSource
  onBackToDiagnostics?: () => void
}

export function JobsPanel(props: JobsPanelProps) {
  const { api, sessions } = props
  const [pair, setPair] = useState({ api, sessions, generation: 0 })
  // Retire the whole view before a replacement API can see the previous selection.
  if (pair.api !== api || pair.sessions !== sessions) {
    setPair({ api, sessions, generation: pair.generation + 1 })
  }
  if (api && sessions) return <JobsView key={pair.generation} {...props} api={api} sessions={sessions} />
  return <BoundJobsPanel key={pair.generation} {...props} />
}

function BoundJobsPanel(props: JobsPanelProps) {
  const binding = useSyncExternalStore(jobsBindings.subscribe, jobsBindings.getSnapshot)
  return (
    <JobsView
      {...props}
      key={binding.generation}
      api={props.api ?? binding.api}
      sessions={props.sessions ?? binding.sessions}
      isCurrent={binding.isCurrent}
    />
  )
}

const alwaysCurrent = () => true

function JobsView({
  api,
  sessions,
  onBackToDiagnostics,
  isCurrent = alwaysCurrent,
}: JobsPanelProps & {
  api: ReturnType<typeof sessionJobsApi>
  sessions: JobsSessionSource
  isCurrent?: () => boolean
}) {
  const { t, locale } = useUiText(JOBS_NAMESPACE, jobsCatalog)
  const { choices, selected, failed, select, onOpenChange, retry } = useJobsSessions(sessions, api, isCurrent)
  const sessionId = selected?.id ?? ''
  const [snapshot, setSnapshot] = useState<JobsSnapshot>()
  const [jobId, setJobId] = useState<string>()
  const [error, setError] = useState(false)
  const [busy, setBusy] = useState(false)
  const [pending, setPending] = useState<string>()
  const [updatedAt, setUpdatedAt] = useState<Date>()
  useSettingsOverlay(!!pending)
  const lifetime = useRequestScope(api, JSON.stringify([sessionId, jobId]))
  // biome-ignore lint/correctness/useExhaustiveDependencies: scope changes retire pending callbacks and reset their UI state.
  useEffect(() => {
    setBusy(false)
    setPending(undefined)
  }, [api, sessionId, jobId])
  useEffect(() => {
    if (!sessionId) return
    let disposed = false
    const active = () => !disposed && isCurrent()
    let timer: ReturnType<typeof setTimeout> | undefined
    let inFlight = false
    let attempts = 0
    let hasRunning = false
    const visible = () => document.visibilityState !== 'hidden'
    async function refresh() {
      if (!active() || inFlight || !visible()) return
      inFlight = true
      let running = hasRunning
      try {
        const value = await api.read(sessionId, jobId)
        if (!active()) return
        running = value.jobs.some((job) => job.status === 'running')
        hasRunning = running
        setSnapshot(value)
        setError(false)
        setUpdatedAt(new Date())
      } catch {
        if (active()) setError(true)
      } finally {
        inFlight = false
        if (active() && running && visible())
          timer = setTimeout(() => void refresh(), Math.min(30_000, 1000 * 2 ** Math.min(5, attempts++)))
      }
    }
    const wake = () => {
      clearTimeout(timer)
      void refresh()
    }
    document.addEventListener('visibilitychange', wake)
    window.addEventListener('agnes:jobs-changed', wake)
    void refresh()
    return () => {
      document.removeEventListener('visibilitychange', wake)
      window.removeEventListener('agnes:jobs-changed', wake)
      disposed = true
      clearTimeout(timer)
    }
  }, [sessionId, jobId, api, isCurrent])
  async function stop() {
    if (busy || !pending || !sessionId || !isCurrent()) return
    const request = captureRequest(lifetime)
    const active = () => isCurrent() && request.isCurrent()
    const scope = sessionId
    const id = pending
    if (!snapshot?.jobs.some((job) => job.id === id && job.owner === 'human' && job.status === 'running'))
      return
    setBusy(true)
    try {
      const result = await api.control(scope, { operation: 'kill', jobId: id })
      if (result && typeof result === 'object' && 'ok' in result && result.ok === false)
        throw new Error('Stop refused')
      if (!active()) return
      setPending(undefined)
      const value = await api.read(scope, jobId)
      if (!active()) return
      setSnapshot(value)
      setError(false)
    } catch {
      if (active()) setError(true)
    } finally {
      if (active()) setBusy(false)
    }
  }
  const sessionChoice = failed ? (
    <Banner tone="error" action={<Button onClick={retry}>{t('retry')}</Button>}>
      {t('sessionsUnavailable')}
    </Banner>
  ) : !choices ? (
    <SettingsState tone="loading">{t('loading')}</SettingsState>
  ) : (
    <Field label={t('session')} htmlFor="jobs-session">
      <SessionPicker
        id="jobs-session"
        testId="jobs-session"
        sessions={choices}
        value={sessionId}
        onChange={(id) => {
          if (busy || !isCurrent() || id === sessionId) return
          select(id)
          setSnapshot(undefined)
          setJobId(undefined)
          setPending(undefined)
          setUpdatedAt(undefined)
          setError(false)
        }}
        label={t('session')}
        locale={locale}
        disabled={busy}
      />
    </Field>
  )
  const updatedLabel = updatedAt ? (
    <time dateTime={updatedAt.toISOString()}>
      {t('updated')} {new Intl.DateTimeFormat(locale, { timeStyle: 'short' }).format(updatedAt)}
    </time>
  ) : undefined
  const showContext = selected && (!choices || sessions.current() === sessionId)
  return (
    <section className="agnes-settings-stack" data-testid="jobs-panel">
      <SettingsPageDescription>{t('jobsHelp')}</SettingsPageDescription>
      {!selected && !choices ? (
        sessionChoice
      ) : choices?.length === 0 ? (
        <EmptyState
          data-testid="jobs-no-sessions"
          icon={<Icon name="clock" size={48} />}
          title={t('noSessions')}
          description={t('chooseSession')}
          actions={
            <>
              <Button
                data-testid="jobs-back-diagnostics"
                onClick={(event) => {
                  if (onBackToDiagnostics) {
                    onBackToDiagnostics()
                    return
                  }
                  const target =
                    event.currentTarget.closest('#config-form, [data-settings-section]') ??
                    event.currentTarget
                  target.dispatchEvent(
                    new CustomEvent('agnes:settings-route', { detail: 'diagnostics', bubbles: true }),
                  )
                }}
              >
                {t('backToDiagnostics')}
              </Button>
              <Button appearance="primary" href="/?new=1">
                {t('newSession')}
              </Button>
            </>
          }
        />
      ) : (
        <SettingsToolbar
          filters={
            showContext ? (
              <SettingsDetails
                compact
                onOpenChange={onOpenChange}
                // The stamp rides in the title's own line box: the toolbar aligns its cells by their
                // bottom edge, which leaves the title and a smaller stamp off one baseline.
                title={
                  <>
                    {`${t('session')}: ${selected.title}`}
                    {updatedLabel && <span className="jobs-session-updated">{updatedLabel}</span>}
                  </>
                }
                data-testid="jobs-session-context"
              >
                {sessionChoice}
              </SettingsDetails>
            ) : (
              sessionChoice
            )
          }
          controls={showContext ? undefined : updatedLabel}
        />
      )}
      {error && (
        <Banner tone="error" data-testid="jobs-error">
          {t('unavailable')}
        </Banner>
      )}
      {sessionId && !snapshot && !error && <SettingsState tone="loading">{t('loading')}</SettingsState>}
      {snapshot && !snapshot.jobs.length && (
        <EmptyState icon={<Icon name="clock" size={48} />} title={t('empty')} description={t('emptyHelp')} />
      )}
      <section data-testid="session-jobs-table" aria-label={t('jobs')}>
        {snapshot?.jobs.map((job) => (
          <ListRow
            key={job.id}
            data-testid={'session-job-' + job.id}
            title={<code>{job.command}</code>}
            meta={[
              job.status === 'failed' ? '' : t(job.status),
              t(`jobKind.${job.kind}`),
              job.code === null ? '' : `${t('exitCode')} ${job.code}`,
            ]
              .filter(Boolean)
              .join(' · ')}
            status={job.status === 'failed' ? <Tag tone="bad">{t('failed')}</Tag> : undefined}
            actions={
              <>
                <Button disabled={busy} onClick={() => setJobId(job.id)}>
                  {t('output')}
                </Button>
                {job.status === 'running' && (
                  <Menu
                    label={t('actions')}
                    trigger={<IconButton name="ellipsis" label={t('actions')} />}
                    items={[
                      {
                        id: 'stop',
                        label: t('kill'),
                        danger: true,
                        disabled: busy || job.owner !== 'human',
                        disabledReason: t('agentOwnedControl'),
                        onSelect: () => setPending(job.id),
                      },
                    ]}
                  />
                )}
              </>
            }
          />
        ))}
      </section>
      {snapshot?.job && (
        <SettingsDetails open title={t('output')}>
          <SettingsCode label={t('output')} data-testid="job-output">
            {snapshot.job.stdout}
            {snapshot.job.stderr}
          </SettingsCode>
        </SettingsDetails>
      )}
      <div role="status" aria-live="polite" data-testid="job-completions">
        {snapshot?.completions.slice(-5).map((job) => (
          <p key={job.id}>
            {t('completedNotice')}: {job.command} · {t(job.status)}
          </p>
        ))}
      </div>
      <Dialog
        focusable={{ focusTriggerAfterClose: false }}
        scrollLock={false}
        getContainer={() => document.body}
        open={!!pending}
        title={t('confirmStop')}
        onCancel={() => {
          if (!busy) setPending(undefined)
        }}
        footer={
          <>
            <Button data-testid="jobs-stop-cancel" disabled={busy} onClick={() => setPending(undefined)}>
              {t('cancel')}
            </Button>
            <Button
              danger
              dangerFilled
              data-testid="jobs-stop-confirm"
              loading={busy}
              onClick={() => void stop()}
            >
              {t('kill')}
            </Button>
          </>
        }
      >
        <p>{t('confirmStopHelp')}</p>
        {error && <SettingsState tone="error">{t('unavailable')}</SettingsState>}
      </Dialog>
    </section>
  )
}
