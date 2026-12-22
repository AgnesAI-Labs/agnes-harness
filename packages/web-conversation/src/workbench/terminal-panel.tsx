import type { SessionJob, SessionJobsReadResult } from '@agnes/protocol'
import type { Session } from '@agnes/sdk/browser'
import type { UiExtensionContext } from '@agnes/web-client'
import { appServerErrorMessage, Button, ConfirmDialog, IconButton, Menu, SettingsState } from '@agnes/web-ui'
import { useEffect, useRef, useState } from 'react'
import { ChildAgentReport } from './child-report.js'
import { panelContext } from './context.js'
import { isVisibleTerminalJob, terminalCount } from './tab-counts.js'
import {
  readTerminalShell,
  rememberTerminalNames,
  rememberTerminalShell,
  terminalStorageKey as storageKey,
  type TerminalShell,
  terminalNames,
  terminalShellScope,
  terminalShells,
} from './terminal-preferences.js'
import { TerminalTabs } from './terminal-tabs.js'
import { TerminalView } from './terminal-view.js'
import { visiblePoll } from './visible-poll.js'

/** The jobs registry names a child agent's job `child:<childKey>`; the composer asks for it by child key. */
const CHILD_JOB_PREFIX = 'child:'

const closedSessions = new Set<string>()
function wasClosed(id: string) {
  try {
    return localStorage.getItem(`${storageKey(id)}.closed`) === 'true'
  } catch {
    return closedSessions.has(id)
  }
}
function markClosed(id: string) {
  closedSessions.add(id)
  try {
    localStorage.setItem(`${storageKey(id)}.closed`, 'true')
  } catch {
    /* memory fallback */
  }
}

type Input = Parameters<Session['jobsControl']>[0]
type PendingInput = {
  sessionId: string
  jobId: string
  alive: boolean
  sending: boolean
  text: string
}
function attachments(id: string): string[] | undefined {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(storageKey(id)) ?? 'null')
    return Array.isArray(value)
      ? value.filter((item): item is string => typeof item === 'string').slice(0, 128)
      : undefined
  } catch {
    return undefined
  }
}
/** A panel owns only subscriptions and attached tabs. The session owns every process. */
export function TerminalPanel({ context }: { context: UiExtensionContext }) {
  const { session, terminalBackend, panelVisible = true } = panelContext(context),
    { t } = context
  const sessionId = session?.id
  const [snapshot, setSnapshot] = useState<SessionJobsReadResult>({ jobs: [], completions: [] })
  const snapshotRef = useRef(snapshot)
  snapshotRef.current = snapshot
  const [ids, setIds] = useState<string[]>([]),
    [active, setActive] = useState('')
  const [actionError, setActionError] = useState(''),
    [readError, setReadError] = useState(''),
    [busy, setBusy] = useState(false),
    [inputBlocked, setInputBlocked] = useState(false)
  const pendingInput = useRef<PendingInput | undefined>(undefined)
  useEffect(() => {
    const queue: PendingInput = {
      sessionId: sessionId ?? '',
      jobId: active,
      alive: true,
      sending: false,
      text: '',
    }
    pendingInput.current = queue
    return () => {
      queue.alive = false
      queue.text = '' // Detach discards unsent UI input; an accepted send and the process remain owned by the session.
    }
  }, [sessionId, active])
  const [refresh, setRefresh] = useState(0)
  const shellScope = terminalShellScope(
    terminalBackend?.remoteOrigin,
    terminalBackend?.platform,
    terminalBackend?.backend,
  )
  const currentShellScope = useRef(shellScope)
  currentShellScope.current = shellScope
  const [shellSelection, setShellSelection] = useState<{ scope: string; shell: TerminalShell }>()
  const shell =
    shellSelection?.scope === shellScope
      ? shellSelection.shell
      : readTerminalShell(shellScope, terminalBackend?.platform)
  const [names, setNames] = useState<Record<string, string>>({})
  const [terminate, setTerminate] = useState<{ job: SessionJob; detach: boolean }>()
  const removed = useRef(new Set<string>())
  const [notice, setNotice] = useState('')
  const [dismissed, setDismissed] = useState('')
  const [missingChild, setMissingChild] = useState('')
  const scope = useRef(session?.id),
    restored = useRef(false)
  // A tab the composer asked for, held until a jobs read names it, and the selection already applied.
  const requestedJob = useRef(''),
    handledSelection = useRef<unknown>()
  scope.current = session?.id
  useEffect(() => {
    restored.current = false
    requestedJob.current = ''
    handledSelection.current = undefined
    setMissingChild('')
    try {
      removed.current = new Set(
        JSON.parse(localStorage.getItem(`${storageKey(sessionId ?? '')}.removed`) ?? '[]'),
      )
    } catch {
      removed.current = new Set()
    }
    setTerminate(undefined)
    const stored = sessionId ? attachments(sessionId) : []
    setBusy(false)
    setInputBlocked(false)
    setIds(stored ?? [])
    setActive(stored?.[0] ?? '')
    setSnapshot({ jobs: [], completions: [] })
    setActionError('')
    setReadError('')
    setNames(sessionId ? terminalNames(sessionId) : {})
  }, [sessionId])
  // A child agent named in the composer tray is a job of this session, so its tab opens here.
  useEffect(() => {
    const childId = (context.selection as { childId?: unknown } | null | undefined)?.childId
    if (typeof childId !== 'string' || !childId || handledSelection.current === context.selection) return
    handledSelection.current = context.selection
    const wanted = `${CHILD_JOB_PREFIX}${childId}`
    requestedJob.current = wanted
    setMissingChild('')
    setIds((values) => (values.includes(wanted) ? values : [...values, wanted]))
    setActive(wanted)
  }, [context.selection])
  // biome-ignore lint/correctness/useExhaustiveDependencies: a completed control receipt restarts polling immediately.
  useEffect(() => {
    if (!session || !panelVisible) return
    let alive = true
    const poll = async () => {
      try {
        let value: SessionJobsReadResult
        const targetId = active || requestedJob.current
        const wantDetail = Boolean(targetId && (restored.current || targetId.startsWith(CHILD_JOB_PREFIX)))
        try {
          // An output response already contains the job list; steady-state polling needs one read.
          value = await session.jobsRead(wantDetail ? targetId : undefined)
        } catch (cause) {
          if (!alive || document.visibilityState === 'hidden') return
          if (!wantDetail) throw cause
          value = await session.jobsRead()
          if (!alive) return
          if (value.jobs.some((job) => job.id === targetId)) throw cause
          const cached = snapshotRef.current.jobs.find(
            (row) => row.id === targetId && row.owner === 'agent' && row.status !== 'running',
          )
          if (cached) value = { ...value, job: cached }
          else if (targetId.startsWith(CHILD_JOB_PREFIX)) {
            setActive(targetId)
            setMissingChild(targetId)
          } else setActive('') // Only a human terminal without cached output is detached on eviction.
        }
        if (!alive) return
        setSnapshot((previous) => ({
          ...value,
          jobs: [
            ...value.jobs.map((row) => ({
              ...previous.jobs.find((known) => known.id === row.id),
              ...(previous.job?.id === row.id ? previous.job : {}),
              ...row,
              ...(value.job?.id === row.id ? value.job : {}),
            })),
            ...previous.jobs.filter(
              (row) =>
                row.owner === 'agent' &&
                row.status !== 'running' &&
                !value.jobs.some((next) => next.id === row.id),
            ),
          ],
        }))
        terminalCount.set(session.id, value.jobs.filter(isVisibleTerminalJob).length)
        setReadError('')
        const exitedOneShotShell = new Set(
          value.jobs
            .filter((row) => row.owner === 'agent' && row.kind === 'shell' && row.status !== 'running')
            .map((row) => row.id),
        )
        const hasJob = (id: string) => value.jobs.some((row) => row.id === id) || value.job?.id === id
        const wanted = requestedJob.current
        if (!restored.current) {
          restored.current = true
          const stored = attachments(session.id)
          const initial = value.jobs
            .filter(
              (job) =>
                !removed.current.has(job.id) &&
                (job.owner === 'agent'
                  ? isVisibleTerminalJob(job) || job.id === wanted
                  : job.status === 'running' || !wasClosed(session.id) || stored?.includes(job.id)),
            )
            .map((job) => job.id)
          setIds(initial)
          if (wanted) {
            if (hasJob(wanted)) {
              requestedJob.current = ''
              setMissingChild('')
              removed.current.delete(wanted)
              setIds((known) => (known.includes(wanted) ? known : [...known, wanted]))
              setActive(wanted)
            } else {
              setActive(wanted)
              setMissingChild(wanted)
            }
          } else {
            setActive(
              initial.find((id) => value.jobs.some((job) => job.id === id && job.owner === 'human')) ??
                initial[0] ??
                '',
            )
          }
          // No terminal is started for the person until they ask for one: opening the dock to watch
          // the agent's jobs must not leave a shell running that nobody uses.
        } else {
          setIds((known) => [
            ...known.filter((id) => !exitedOneShotShell.has(id) || id === active),
            ...value.jobs
              .filter(
                (row) =>
                  !known.includes(row.id) &&
                  !removed.current.has(row.id) &&
                  (row.owner !== 'agent' || isVisibleTerminalJob(row) || row.id === wanted),
              )
              .map((row) => row.id),
          ])
          if (wanted) {
            if (hasJob(wanted)) {
              requestedJob.current = ''
              setMissingChild('')
              removed.current.delete(wanted)
              setIds((known) => (known.includes(wanted) ? known : [...known, wanted]))
              setActive(wanted)
            } else {
              setActive(wanted)
              setMissingChild(wanted)
            }
          } else if (active.startsWith(CHILD_JOB_PREFIX)) {
            if (hasJob(active)) {
              setMissingChild('')
            } else {
              const cached = snapshotRef.current.jobs.find(
                (row) => row.id === active && row.owner === 'agent' && row.status !== 'running',
              )
              if (!cached) setMissingChild(active)
            }
          }
        }
      } catch (cause) {
        if (alive)
          setReadError(appServerErrorMessage(cause, document.documentElement.lang) ?? t('workbench.error'))
      }
    }
    const stop = visiblePoll(poll, 1000)
    // Closing the dock, switching sessions and disposing registration only detach the UI.
    return () => {
      alive = false
      stop()
    }
  }, [session, panelVisible, active, refresh, t])
  useEffect(() => {
    if (sessionId && restored.current)
      try {
        localStorage.setItem(storageKey(sessionId), JSON.stringify(ids))
      } catch {
        /* tabs remain attached in memory */
      }
  }, [sessionId, ids])
  const selectTab = (id: string) => {
    requestedJob.current = ''
    setMissingChild('')
    setActive(id)
  }
  const attach = (id: string) => {
    requestedJob.current = ''
    setMissingChild('')
    setIds((values) => (values.includes(id) ? values : [...values, id]))
    setActive(id)
  }
  const detach = (id: string) => {
    if (sessionId && snapshot.jobs.some((row) => row.id === id && row.owner === 'human'))
      markClosed(sessionId)
    removed.current.add(id)
    if (sessionId)
      try {
        localStorage.setItem(`${storageKey(sessionId)}.removed`, JSON.stringify([...removed.current]))
      } catch {
        /* memory only */
      }
    setIds((values) => values.filter((value) => value !== id))
    setActive((value) =>
      value === id
        ? (ids.find((next) => next !== id && snapshot.jobs.some((job) => job.id === next)) ?? '')
        : value,
    )
  }
  const control = async (input: Input, closeId?: string) => {
    if (!session) return false
    const id = session.id
    setBusy(true)
    if (input.operation !== 'send') setInputBlocked(true)
    try {
      const result = await session.jobsControl(input)
      if (scope.current !== id) return false
      setActionError('')
      if ('id' in result.output) {
        const receipt = result.output
        // Render backend-confirmed lifecycle facts immediately; no extra poll is needed to show kill.
        setSnapshot((value) => ({
          ...value,
          jobs: value.jobs.some((row) => row.id === receipt.id)
            ? value.jobs.map((row) => (row.id === receipt.id ? receipt : row))
            : [...value.jobs, receipt],
          job: { ...(value.job?.id === receipt.id ? value.job : {}), ...receipt },
        }))
        if (input.operation === 'open') attach(receipt.id)
      }
      if (closeId) detach(closeId)
      setRefresh((value) => value + 1)
      return true
    } catch (cause) {
      if (scope.current === id)
        setActionError(appServerErrorMessage(cause, document.documentElement.lang) ?? t('workbench.error'))
      return false
    } finally {
      if (scope.current === id) {
        setBusy(false)
        if (input.operation !== 'send') setInputBlocked(false)
      }
    }
  }
  const sendInput = (jobId: string, text: string) => {
    const queue = pendingInput.current
    if (!queue?.alive || queue.sessionId !== sessionId || queue.jobId !== jobId) return
    if (new TextEncoder().encode(queue.text + text).length > 65536) {
      setDismissed('')
      setNotice(t('workbench.terminal.inputFull'))
      return
    }
    queue.text += text
    if (queue.sending) return
    queue.sending = true
    void (async () => {
      while (queue.alive && queue.text) {
        const batch = queue.text
        queue.text = ''
        // One in-flight input request preserves keystroke order and avoids RPC overload.
        if (!(await control({ operation: 'send', jobId, text: batch }))) {
          queue.text = '' // Never retry uncertain input or continue a partially refused command.
          break
        }
      }
      queue.sending = false
    })()
  }
  const tabs = ids
    .flatMap((id) => snapshot.jobs.filter((job) => job.id === id))
    .sort((a, b) => Number(a.owner === 'agent') - Number(b.owner === 'agent'))
  const job: SessionJob | undefined =
    snapshot.job?.id === active ? snapshot.job : snapshot.jobs.find((row) => row.id === active)
  const human = job?.owner === 'human',
    running = job?.status === 'running'
  // biome-ignore lint/correctness/useExhaustiveDependencies: notices belong to the active session attachment.
  useEffect(() => {
    setNotice('')
    setDismissed('')
  }, [active, sessionId])
  if (!session) return <SettingsState tone="empty">{t('workbench.session')}</SettingsState>

  // A child agent's `command` is its provider id. Prefer the explicit task label when present; the
  // built-in provider otherwise names the subagent and keeps two children apart with its job id.
  const shellLabel = (value: string) =>
    terminalBackend?.platform === 'win32' && value === 'pwsh' ? 'PowerShell' : value
  const name = (row: SessionJob) =>
    names[row.id] ??
    (row.owner === 'human'
      ? shellLabel(row.shell ?? row.command)
      : row.kind === 'child'
        ? row.childLabel ||
          (row.command === 'in-process'
            ? `${t('workbench.terminal.childAgent')} · ${row.id.slice(-6)}`
            : row.command)
        : row.command)
  const create = (choice: TerminalShell | undefined) => {
    void control({ operation: 'open', ...(choice ? { shell: choice } : {}), columns: 100, rows: 30 }).then(
      (accepted) => {
        if (!accepted || !choice || currentShellScope.current !== shellScope) return
        setShellSelection({ scope: shellScope, shell: choice })
        rememberTerminalShell(choice, shellScope)
      },
    )
  }
  const menuItems = [
    ...terminalShells.map((choice) => ({
      id: choice,
      label: `${t('workbench.terminal.new')} · ${shellLabel(choice)}${choice === shell ? ` · ${t('workbench.terminal.lastUsed')}` : ''}`,
      disabled: busy,
      onSelect: () => create(choice),
    })),
  ]
  const error = actionError || readError
  const warning = notice || (job?.truncated ? t('workbench.terminal.truncated') : '')
  return (
    <section
      className="workbench-terminal"
      data-testid="terminal-panel"
      aria-label={t('workbench.terminal.title')}
    >
      {error && <SettingsState tone="error">{error}</SettingsState>}
      <div className="workbench-terminal-body">
        <div className="workbench-terminal-bar">
          <div className="workbench-terminal-group">
            {t('workbench.terminal.title')}
            <Menu
              label={t('workbench.terminal.newMenu')}
              triggerMode="contextMenu"
              items={menuItems}
              trigger={
                <IconButton
                  name="plus"
                  data-testid="terminal-new"
                  label={`${t('workbench.terminal.new')} (${shell ? shellLabel(shell) : t('workbench.terminal.defaultShell')})`}
                  disabled={busy}
                  onClick={() => create(shell)}
                />
              }
            />
          </div>

          <TerminalTabs
            tabs={tabs}
            active={active}
            busy={busy}
            t={t}
            name={name}
            select={selectTab}
            rename={(id, value) => {
              const next = { ...names, [id]: value }
              setNames(next)
              rememberTerminalNames(session.id, next)
            }}
            close={(tab) =>
              tab.owner === 'human' && tab.status === 'running'
                ? setTerminate({ job: tab, detach: true })
                : detach(tab.id)
            }
            interrupt={(tab) => void control({ operation: 'signal', jobId: tab.id, signal: 'SIGINT' })}
            kill={(tab) => setTerminate({ job: tab, detach: false })}
          />
        </div>
        {job ? (
          <section
            id="terminal-job-content"
            aria-labelledby={`terminal-tab-${job.id}`}
            className="workbench-terminal-job"
          >
            {warning && dismissed !== warning && (
              <div className="workbench-terminal-note" role="status">
                {warning}
                <IconButton
                  name="x"
                  label={t('workbench.terminal.dismiss')}
                  onClick={() => {
                    setDismissed(warning)
                    setNotice('')
                  }}
                />
              </div>
            )}
            {job.kind === 'child' ? (
              <ChildAgentReport job={job} t={t} />
            ) : (
              <TerminalView
                loading={t('workbench.terminal.loading')}
                failure={t('workbench.terminal.loadFailed')}
                key={`${session.id}:${job.id}`}
                stdout={job.stdout ?? ''}
                stderr={job.stderr ?? ''}
                label={t('workbench.terminal.output')}
                writable={human && running && !inputBlocked}
                exitLine={
                  !running && job.code !== null
                    ? t('workbench.terminal.exited', { code: job.code })
                    : undefined
                }
                exitTone={job.code === 0 ? 'neutral' : 'danger'}
                onData={(text) => sendInput(job.id, text)}
                onResize={(columns, rows) => {
                  const id = session.id
                  void session
                    .jobsControl({ operation: 'resize', jobId: job.id, columns, rows })
                    .catch((cause) => {
                      if (scope.current === id)
                        setActionError(
                          appServerErrorMessage(cause, document.documentElement.lang) ?? t('workbench.error'),
                        )
                    })
                }}
              />
            )}
            {!human && (
              <div className="workbench-terminal-readonly">
                {job.kind === 'child'
                  ? t('workbench.terminal.childReadonly')
                  : t('workbench.terminal.readonly')}
                <Button type="text" size="small" onClick={() => detach(job.id)}>
                  {t('workbench.terminal.remove')}
                </Button>
              </div>
            )}
          </section>
        ) : (
          <div className="workbench-terminal-empty" data-testid="terminal-empty">
            {missingChild && active === missingChild && (
              <SettingsState tone="empty" data-testid="terminal-child-unavailable">
                {t('workbench.terminal.childUnavailable')}
              </SettingsState>
            )}
            <Button type="text" disabled={busy} onClick={() => create(shell)}>
              + {t('workbench.terminal.new')}
            </Button>
          </div>
        )}
      </div>
      <ConfirmDialog
        open={!!terminate}
        title={t('workbench.terminal.kill')}
        confirmLabel={t('workbench.terminal.kill')}
        destructive
        busy={busy}
        onCancel={() => setTerminate(undefined)}
        onConfirm={() => {
          if (!terminate) return
          const target = terminate
          markClosed(session.id)
          void control(
            { operation: 'kill', jobId: target.job.id },
            target.detach ? target.job.id : undefined,
          ).then((ok) => {
            if (ok) setTerminate((current) => (current === target ? undefined : current))
          })
        }}
      >
        {terminate ? name(terminate.job) : ''}
      </ConfirmDialog>
    </section>
  )
}
