import type { SchedulesListParams } from '@agnes/protocol'
import {
  Button,
  ConfirmDialog,
  EmptyState,
  Icon,
  IconButton,
  invalidateResource,
  ListRow,
  Loadable,
  Menu,
  MetaText,
  reportSuccess,
  Segmented,
  SettingsDetails,
  SettingsList,
  SettingsPageActions,
  SettingsPageDescription,
  SettingsSection,
  SettingsState,
  StateSwitch,
  StatusDot,
  setResource,
  Tag,
  usePushStack,
  useResource,
  useUiText,
} from '@agnes/web-ui'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { captureRequest, useRequestScope } from './async-request.js'
import { AUTOMATION_NAMESPACE, automationCatalog } from './automation-locale.js'
import { SETTINGS_NAMESPACE, settingsCatalog } from './locales.js'
import { useSettingsOverlay } from './overlay.js'
import {
  type ScheduleAction,
  ScheduleControlFeedback,
  type ScheduleControlResult,
} from './schedule-control-feedback.js'
import { matchesSchedule, ScheduleFilters, type TaskStatus, type TaskTarget } from './schedule-filters.js'
import {
  draftOf,
  emptyDraft,
  type ScheduleDraft,
  ScheduleEditor,
  schedulePageId,
  selectorOf,
  targetOf,
} from './schedule-form.js'
import {
  activityOf,
  folderName,
  rowsOf,
  type ScheduleChoices,
  type ScheduleRow,
  type ScheduleRun,
  type SessionInfo,
  sessionsOf,
  type Workspace,
  workspacesOf,
} from './schedule-model.js'
import { useScheduleOrder } from './schedule-order.js'
import { ScheduleHistory, ScheduleRecords, type ScheduleRecordsApi } from './schedule-records.js'
import { useScheduleRefresh } from './schedule-refresh.js'
import {
  codeOf,
  describeSchedule,
  moment,
  reasonText,
  runDuration,
  type Text,
  when,
} from './schedule-text.js'

export { describeSchedule, localTimeZone } from './schedule-text.js'

export type SchedulesApi = ScheduleRecordsApi & {
  list(params: SchedulesListParams): Promise<unknown>
  upsert(params: unknown): Promise<unknown>
  archive(params: { id: string }): Promise<unknown>
  /** Run now, pause or resume; absent on a daemon without `schedules.control`. */
  control?(params: { id: string; action: ScheduleAction }): Promise<unknown>
  /** The session the user came from: the default for a session target and for the workspace. */
  sessionKey(): string | undefined
  selectedWorkspace?(): string | undefined
  /** `workspace.list` and `session.list` results, read once when the page opens. */
  workspaces?(): Promise<unknown>
  sessions?(): Promise<unknown>
  /** Execution modes, presets and models a new session may use; empty when admin reads are not allowed. */
  choices?(): Promise<ScheduleChoices>
}

const NO_CHOICES: ScheduleChoices = { modes: [], presets: [], models: [] }

/** The session a run happened in, opened in the workbench. */
const sessionHref = (key: string) => `/?session=${encodeURIComponent(key)}`

/** Exceptions are tags; a run that went through is a quiet dot and a word. */
function OutcomeTag({ run, ux }: { run: ScheduleRun; ux: Text }) {
  const label = ux(`outcome.${run.outcome}`)
  if (run.needsAttention || ['failed', 'waiting_approval', 'needs_attention'].includes(run.outcome))
    return (
      <Tag
        tone={run.outcome === 'failed' ? 'bad' : 'warn'}
        data-testid="schedules-outcome"
        data-outcome={run.outcome}
      >
        {label}
      </Tag>
    )
  return (
    <span className="automation-status" data-testid="schedules-outcome" data-outcome={run.outcome}>
      <StatusDot tone="success" />
      {label}
    </span>
  )
}

function RunHistory({ runs, ux }: { runs: readonly ScheduleRun[]; ux: Text }) {
  return (
    <SettingsDetails
      compact
      title={ux('historyCount', { count: runs.length })}
      data-testid="schedules-history"
    >
      <ul className="automation-history">
        {[...runs].reverse().map((run) => {
          const took = runDuration(run, ux)
          const reason =
            run.needsAttention ||
            run.outcome === 'failed' ||
            run.outcome === 'waiting_approval' ||
            run.outcome === 'needs_attention'
              ? (reasonText(run.reason, ux) ?? run.detail)
              : undefined
          return (
            <li
              key={`${run.at}:${run.sessionKey ?? ''}:${run.outcome}`}
              data-testid="schedules-delivery"
              data-outcome={run.outcome}
              data-failed={run.outcome === 'failed' ? true : undefined}
            >
              <Icon
                name={
                  run.outcome === 'failed'
                    ? 'x'
                    : ['waiting_approval', 'needs_attention'].includes(run.outcome)
                      ? 'clock'
                      : 'check'
                }
                size={16}
              />
              {moment(run.at)}
              <OutcomeTag run={run} ux={ux} />
              {(run.needsAttention || ['waiting_approval', 'needs_attention'].includes(run.outcome)) && (
                <MetaText>{ux('needsAttention')}</MetaText>
              )}
              {took && <MetaText>{took}</MetaText>}
              {reason && <MetaText>{reason}</MetaText>}
              {run.sessionKey && (
                <a data-testid="schedules-run-session" href={sessionHref(run.sessionKey)}>
                  {run.outcome === 'waiting_approval' ? ux('approve') : ux('openRunSession')}
                </a>
              )}
            </li>
          )
        })}
      </ul>
    </SettingsDetails>
  )
}

/** A one-line read of a code-bearing failure; the generic sentence when there is no known code. */
function failureText(error: unknown, ux: Text, t: Text): string {
  return reasonText(codeOf(error), ux) ?? t('schedulesError')
}

/** One cache entry per backend, so two pages reading different daemons never share a list. */
const apiKeys = new WeakMap<object, number>()
let apis = 0
function apiKey(api: object): number {
  let key = apiKeys.get(api)
  if (key === undefined) {
    key = ++apis
    apiKeys.set(api, key)
  }
  return key
}

export function SchedulesPage({
  api,
  t,
  actionsHost,
}: {
  api?: SchedulesApi | undefined
  t(key: string): string
  /**
   * Where the page that hosts this list wants its primary action. Without one, the action and the
   * one-line description go to the enclosing settings page header.
   */
  actionsHost?: HTMLElement | null | undefined
}) {
  const { t: ux } = useUiText(AUTOMATION_NAMESPACE, automationCatalog)
  const [filter, setFilter] = useState<TaskTarget>('all')
  const [includeArchived, setIncludeArchived] = useState(false)
  const [view, setView] = useState('tasks')
  const [filtersOpen, setFiltersOpen] = useState(false)
  const filtersId = useId()
  const [search, setSearch] = useState('')
  const [status, setStatus] = useState<TaskStatus>('all')
  const [workspaceFilter, setWorkspaceFilter] = useState('')
  const query = useMemo<SchedulesListParams>(
    () =>
      view === 'results'
        ? { scope: 'all', includeArchived: true }
        : {
            scope: 'all',
            includeArchived: true,
            ...(search.trim() ? { search: search.trim() } : {}),
            ...(status !== 'all' ? { status } : {}),
            ...(workspaceFilter ? { workspace: workspaceFilter } : {}),
            ...(filter !== 'all' ? { targetKind: filter } : {}),
          },
    [search, status, workspaceFilter, view, filter],
  )
  // The list is a cached read: shown at once when the page opens again, refreshed behind.
  const listKey = api ? `schedules:${apiKey(api)}:${JSON.stringify(query)}` : undefined
  const list = useResource(listKey, () => (api as SchedulesApi).list(query), {
    revalidateOnFocus: false,
  })
  const observedRows = useMemo(() => (list.data === undefined ? [] : rowsOf(list.data)), [list.data])
  const rows = useScheduleOrder(listKey, observedRows)
  const loading = list.loading
  // Failures of an action the reader took; a failed read shows where the list is.
  const [error, setError] = useState<unknown>()
  const [formError, setFormError] = useState<unknown>()
  const setNotice = (message: string | undefined) => {
    if (message) reportSuccess('schedules', message)
  }
  const [controlResult, setControlResult] = useState<ScheduleControlResult>()
  const [pending, setPending] = useState<string>()
  // Two busy states: the form/dialog write, and the row whose control request is running. A row
  // action must not grey out unrelated buttons (the header's new-task button in particular).
  const [saving, setSaving] = useState(false)
  const [pendingRow, setPendingRow] = useState<string>()
  // New and edit open as pages inside Automation: the open page is the address (`view=schedule-…`).
  const nav = usePushStack()
  const top = nav.stack.at(-1)
  const lifetime = useRequestScope(api, top)
  const formOpen = top?.startsWith('schedule-') === true
  const editing = formOpen && top !== schedulePageId(undefined) ? top.slice('schedule-'.length) : undefined
  /** The page whose draft the form holds; a link opened directly fills it once its row is known. */
  const prepared = useRef<string>()
  const [workspaces, setWorkspaces] = useState<Workspace[]>([])
  const [sessions, setSessions] = useState<SessionInfo[]>([])
  const [choices, setChoices] = useState<ScheduleChoices>(NO_CHOICES)
  const sessionKey = api?.sessionKey()
  const [draft, setDraft] = useState<ScheduleDraft>(() => emptyDraft({ sessionKey, now: Date.now() }))
  useSettingsOverlay(formOpen || !!pending)
  // biome-ignore lint/correctness/useExhaustiveDependencies: each page or connection starts a fresh operation scope.
  useEffect(() => {
    setSaving(false)
    setPendingRow(undefined)
    setError(undefined)
    setControlResult(undefined)
    setFormError(undefined)
  }, [api, top])
  // Names for targets: workspace and session titles, and what a new session may be started with.
  useEffect(() => {
    if (!api) return
    let current = true
    void api
      .workspaces?.()
      .then((value) => current && setWorkspaces(workspacesOf(value)))
      .catch(() => undefined)
    void api
      .sessions?.()
      .then((value) => current && setSessions(sessionsOf(value).filter((session) => !session.archived)))
      .catch(() => undefined)
    void api
      .choices?.()
      .then((value) => current && setChoices(value))
      .catch(() => undefined)
    return () => {
      current = false
    }
  }, [api])
  /**
   * After a write every cached schedule list reads again. A background re-read stays quiet: it
   * replaces the cached list without a loading state or the page progress bar.
   */
  const refresh = useCallback(
    (quiet = false) => {
      if (!api) return Promise.resolve()
      if (!quiet) {
        invalidateResource('schedules')
        return Promise.resolve()
      }
      const request = captureRequest(lifetime)
      return api
        .list(query)
        .then((value) => {
          if (request.isCurrent() && listKey) setResource(listKey, value)
        })
        .catch(() => undefined)
    },
    [api, listKey, lifetime, query],
  )
  const activity = activityOf(list.data)
  const live = useScheduleRefresh(() => refresh(true), rows, Boolean(api), activity)
  const sessionTitle = useMemo(() => new Map(sessions.map((item) => [item.id, item])), [sessions])
  const workspaceName = useMemo(() => new Map(workspaces.map((item) => [item.path, item.name])), [workspaces])
  const homeWorkspace = () => {
    const from = api?.selectedWorkspace?.() ?? (sessionKey ? sessionTitle.get(sessionKey)?.cwd : undefined)
    return (
      (from &&
      workspaces.some((item) => item.path === from && item.available && item.managedRole !== 'legacy')
        ? from
        : undefined) ||
      workspaces.find((item) => item.available && item.managedRole !== 'legacy')?.path ||
      ''
    )
  }
  const visible = rows.filter(
    (row) =>
      (row.status !== 'archived' || includeArchived || status === 'archived') &&
      (filter === 'all' || row.target.kind === filter) &&
      matchesSchedule(row, search, status, workspaceFilter, sessionTitle),
  )
  // Keep the filter controls available while a query matches no tasks.
  const nonArchivedCount = rows.filter((row) => row.status !== 'archived').length
  const hasArchived = rows.length > nonArchivedCount
  const filtered = search !== '' || status !== 'all' || workspaceFilter !== '' || filter !== 'all'
  const toolsVisible = nonArchivedCount > 0 || filtered || includeArchived
  const filtersVisible = nonArchivedCount >= 2 || filtered || includeArchived
  const save = async () => {
    if (!api || saving || pendingRow) return
    const request = captureRequest(lifetime)
    setFormError(undefined)
    setSaving(true)
    try {
      const result = (await api.upsert({
        ...(editing ? { id: editing } : {}),
        title: draft.title.trim(),
        prompt: draft.prompt.trim(),
        selector: selectorOf(draft),
        target: targetOf(draft, choices),
        ...((!draft.saved || draft.mode !== draft.saved.mode) &&
        choices.modes.find((mode) => mode.key === draft.mode)?.businessAgent
          ? { agent: draft.mode }
          : {}),
      })) as { id?: string; code?: string; updated?: boolean }
      if (!request.isCurrent()) return
      if (result.updated === false) {
        setFormError(result)
        return
      }
      setNotice(t(editing ? 'schedulesSaved' : 'schedulesCreated'))
      nav.back()
    } catch (reason) {
      if (request.isCurrent()) setFormError(reason)
      return
    } finally {
      if (request.isCurrent()) setSaving(false)
    }
    // The list reloads on its own; the page stays usable meanwhile.
    void refresh()
  }
  const control = async (row: ScheduleRow, action: ScheduleAction) => {
    if (!api?.control || saving || pendingRow) return
    const request = captureRequest(lifetime)
    setControlResult(undefined)
    setPendingRow(row.id)
    try {
      const result = (await api.control({ id: row.id, action })) as { updated?: boolean; code?: string }
      if (!request.isCurrent()) return
      if (result.updated === false) {
        setControlResult({ id: row.id, action, error: { code: result.code } })
        return
      }
      if (action === 'run') {
        live.expectRun()
        setControlResult({ id: row.id, action, requested: true })
      } else setNotice(ux(action === 'pause' ? 'noticePaused' : 'noticeResumed'))
    } catch (reason) {
      if (request.isCurrent()) setControlResult({ id: row.id, action, error: reason })
      return
    } finally {
      if (request.isCurrent()) setPendingRow(undefined)
    }
    void refresh(true)
  }
  const prepareNew = () => {
    prepared.current = schedulePageId(undefined)
    setFormError(undefined)
    setDraft(emptyDraft({ sessionKey, cwd: homeWorkspace(), now: Date.now() }))
  }
  const prepareEdit = (row: ScheduleRow) => {
    prepared.current = schedulePageId(row.id)
    setFormError(undefined)
    const next = draftOf(row, choices, Date.now())
    setDraft({ ...next, sessionKey: next.sessionKey || sessionKey || '', cwd: next.cwd || homeWorkspace() })
  }
  const openNew = () => {
    prepareNew()
    nav.open(schedulePageId(undefined))
  }
  const openEdit = (row: ScheduleRow) => {
    prepareEdit(row)
    nav.open(schedulePageId(row.id))
  }
  // A link (or a reload) that names the form opens it here: a new task at once, a task once its row is read.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the form is prepared once per opened page.
  useEffect(() => {
    if (!formOpen || !top) {
      prepared.current = undefined
      return
    }
    if (prepared.current === top) return
    if (top === schedulePageId(undefined)) return prepareNew()
    const row = rows.find((item) => schedulePageId(item.id) === top)
    if (row) prepareEdit(row)
  }, [formOpen, top, rows])
  // A form opened before the workspaces were read gets the default workspace once they are.
  // biome-ignore lint/correctness/useExhaustiveDependencies: fills one empty field once the list arrives.
  useEffect(() => {
    if (!formOpen || editing || draft.cwd) return
    const cwd = homeWorkspace()
    if (cwd) setDraft((current) => (current.cwd ? current : { ...current, cwd }))
  }, [formOpen, editing, workspaces, sessions])
  const create = (
    <Button
      appearance="primary"
      icon={<Icon name="plus" size={16} />}
      data-testid="schedules-new"
      disabled={!api}
      onClick={openNew}
    >
      {ux('newSchedule')}
    </Button>
  )
  const illustratedEmpty = actionsHost != null && !filtered && list.error === undefined
  const targetText = (row: ScheduleRow) => {
    const target = row.target
    if (target.kind === 'new-session')
      return ux('targetNewRow', { workspace: workspaceName.get(target.cwd) || folderName(target.cwd) })
    return ux('targetSessionRow', {
      title: sessionTitle.get(target.sessionKey)?.title || ux('sessionUntitled'),
    })
  }
  const taskFilters = (
    <ScheduleFilters
      search={search}
      status={status}
      target={filter}
      workspace={workspaceFilter}
      workspaces={workspaces}
      onSearch={setSearch}
      onStatus={setStatus}
      onTarget={setFilter}
      onWorkspace={setWorkspaceFilter}
      ux={ux}
    >
      <label
        className="agnes-settings-checkbox automation-toolbar-switch"
        htmlFor="schedules-include-archived"
      >
        <StateSwitch
          id="schedules-include-archived"
          testId="schedules-include-archived"
          label={t('schedulesIncludeArchived')}
          disabled={false}
          checked={includeArchived}
          onToggle={setIncludeArchived}
        />
        <span>{t('schedulesIncludeArchived')}</span>
      </label>
    </ScheduleFilters>
  )
  return (
    <section data-testid="schedules-page" className="automation-panel">
      {actionsHost === undefined ? (
        <>
          {(list.data === undefined || toolsVisible) && <SettingsPageActions>{create}</SettingsPageActions>}
          <SettingsPageDescription>{ux('schedulesIntro')}</SettingsPageDescription>
        </>
      ) : (
        actionsHost && createPortal(create, actionsHost)
      )}
      {!api && (
        <SettingsState tone="error" data-testid="schedules-error">
          {t('schedulesUnavailable')}
        </SettingsState>
      )}
      {(api?.history && toolsVisible) || (view === 'tasks' && filtersVisible) ? (
        <div className="automation-list-tools">
          {api?.history && toolsVisible && (
            <Segmented
              label={ux('automationView')}
              value={view}
              onChange={setView}
              options={[
                { value: 'tasks', label: ux('taskList'), testId: 'schedules-view-tasks' },
                { value: 'results', label: ux('resultInbox'), testId: 'schedules-view-results' },
              ]}
            />
          )}
          {view === 'tasks' &&
            filtersVisible &&
            (actionsHost === undefined ? (
              taskFilters
            ) : (
              <>
                <Button
                  appearance="secondary"
                  className="automation-filter-button"
                  icon={<Icon name="sliders-horizontal" size={16} />}
                  aria-expanded={filtersOpen}
                  aria-controls={filtersId}
                  onClick={() => setFiltersOpen(!filtersOpen)}
                >
                  {ux('taskFilters')}
                </Button>
                <div id={filtersId} className="automation-filter-panel" hidden={!filtersOpen}>
                  {taskFilters}
                </div>
              </>
            ))}
        </div>
      ) : null}
      {view === 'results' && api && <ScheduleRecords api={api} refreshKey={rows} />}
      <ScheduleEditor
        pageId={formOpen && top ? top : schedulePageId(undefined)}
        editing={!!editing}
        draft={draft}
        onDraft={(next) => {
          if (
            codeOf(formError) === 'not_future' &&
            (next.at !== draft.at || next.frequency !== draft.frequency)
          )
            setFormError(undefined)
          setDraft(next)
        }}
        choices={choices}
        workspaces={workspaces}
        sessions={sessions}
        busy={saving}
        error={formError === undefined ? undefined : failureText(formError, ux, t)}
        t={t}
        ux={ux}
        onCancel={nav.back}
        onSubmit={() => void save()}
      />
      {api && view === 'tasks' && (
        <Loadable
          loading={loading}
          error={list.error}
          hasData={list.data !== undefined}
          onRetry={list.reload}
          errorText={
            list.error === undefined ? undefined : (
              <span data-testid="schedules-error">{failureText(list.error, ux, t)}</span>
            )
          }
          shape="rows"
        >
          {visible.length === 0 && (
            <EmptyState
              data-testid="schedules-empty"
              className={illustratedEmpty ? 'automation-empty' : undefined}
              icon={
                illustratedEmpty ? (
                  <img src="/schedules-empty.png" alt="" width={120} height={120} />
                ) : (
                  <Icon name="clock" size={48} />
                )
              }
              title={filtered ? ux('noMatchingTasks') : t('schedulesEmpty')}
              description={filtered ? ux('changeFilters') : undefined}
              actions={
                filtered || (actionsHost != null && (!hasArchived || includeArchived)) ? undefined : (
                  <>
                    {actionsHost == null && create}
                    {hasArchived && !includeArchived && (
                      <Button
                        appearance="ghost"
                        data-testid="schedules-show-archived"
                        onClick={() => setIncludeArchived(true)}
                      >
                        {ux('viewArchived')}
                      </Button>
                    )}
                  </>
                )
              }
            />
          )}
          {visible.length > 0 && (
            <SettingsList className="automation-task-list">
              {visible.map((row) => {
                const live = row.status === 'active' || row.status === 'paused'
                const result = controlResult?.id === row.id ? controlResult : undefined
                const last = row.runs.at(-1)
                const outstanding = row.runs.findLast((run) =>
                  ['running', 'waiting_approval', 'needs_attention'].includes(run.outcome),
                )
                const statusRun = row.status === 'ended' ? outstanding : last
                const resultSession = statusRun?.sessionKey ?? last?.sessionKey
                const target = row.target
                const link = target.kind === 'session' ? target.sessionKey : undefined
                const displayTitle =
                  row.status === 'paused'
                    ? row.title.replace(/\s*[（(](?:已暂停|paused)[）)]\s*$/i, '').trim() || row.title
                    : row.title
                const runActions = live && (
                  <>
                    {last?.sessionKey && (
                      <a data-testid="schedules-view-results" href={sessionHref(last.sessionKey)}>
                        {ux('viewResults')}
                      </a>
                    )}
                    {api?.control && (
                      <Button
                        size="small"
                        appearance="primary"
                        className="automation-run-action"
                        data-testid="schedules-run-now"
                        disabled={
                          row.status !== 'active' || pendingRow === row.id || last?.outcome === 'running'
                        }
                        onClick={() => void control(row, 'run')}
                      >
                        {ux('runNow')}
                      </Button>
                    )}
                  </>
                )
                return (
                  <ListRow
                    key={row.id}
                    className="automation-row"
                    data-testid="schedules-row"
                    data-status={row.status}
                    data-target={target.kind}
                    icon={<Icon name="clock" size={16} />}
                    title={displayTitle}
                    {...(resultSession ? { onOpen: () => location.assign(sessionHref(resultSession)) } : {})}
                    description={
                      <>
                        {link ? (
                          <a data-testid="schedules-target-link" href={sessionHref(link)}>
                            {targetText(row)}
                          </a>
                        ) : (
                          <span data-testid="schedules-target-text">{targetText(row)}</span>
                        )}
                        {' · '}
                        {describeSchedule(row.selector, t, ux)}
                        {' · '}
                        <span data-testid="schedules-next">
                          {t('schedulesNext')}{' '}
                          {row.nextRunAt === null ? t('schedulesNone') : when(row.nextRunAt, ux)}
                        </span>
                      </>
                    }
                    actions={
                      live && (
                        <>
                          <StateSwitch
                            testId="schedules-enabled"
                            label={ux('enabledLabel', { title: row.title })}
                            busy={pendingRow === row.id}
                            disabled={!api?.control}
                            checked={row.status === 'active'}
                            onToggle={(checked) => void control(row, checked ? 'resume' : 'pause')}
                          />
                          <Menu
                            label={ux('more', { title: row.title })}
                            trigger={
                              <IconButton
                                size="small"
                                appearance="ghost"
                                data-testid="schedules-actions"
                                name="ellipsis"
                                label={ux('more', { title: row.title })}
                              />
                            }
                            items={[
                              {
                                id: 'edit',
                                label: ux('edit'),
                                testId: 'schedules-edit',
                                onSelect: () => openEdit(row),
                              },
                              {
                                id: 'archive',
                                label: ux('archive'),
                                danger: true,
                                testId: 'schedules-archive',
                                ariaLabel: ux('archiveLabel', { title: row.title }),
                                onSelect: () => {
                                  setError(undefined)
                                  setPending(row.id)
                                },
                              },
                            ]}
                          />
                        </>
                      )
                    }
                    footer={
                      <div className="automation-task-footer">
                        <div className="automation-task-status">
                          {row.status === 'active' || (row.status === 'ended' && statusRun) ? (
                            statusRun ? (
                              <OutcomeTag run={statusRun} ux={ux} />
                            ) : (
                              <span className="automation-status" data-outcome="not-run">
                                <StatusDot tone="accent" />
                                {ux('noRuns')}
                              </span>
                            )
                          ) : (
                            <Tag tone="info" data-testid="schedules-status">
                              {ux(`status.${row.status}`)}
                            </Tag>
                          )}
                        </div>
                        {api?.history ? (
                          <ScheduleHistory api={api} id={row.id} refreshKey={rows} actions={runActions} />
                        ) : (
                          runActions && <div className="automation-task-buttons">{runActions}</div>
                        )}
                        {!api?.history && row.runs.length > 0 && <RunHistory runs={row.runs} ux={ux} />}
                      </div>
                    }
                  >
                    {result && api?.control && live && (
                      <ScheduleControlFeedback
                        result={result}
                        message={
                          'requested' in result
                            ? ux('runStarted')
                            : result.action === 'run' && !codeOf(result.error)
                              ? ux('runUnconfirmed')
                              : failureText(result.error, ux, t)
                        }
                        actionLabel={result?.action === 'run' ? ux('checkRun') : t('retry')}
                        busy={saving || !!pendingRow}
                        onAction={() => {
                          if (!('error' in result)) return
                          if (result.action === 'run') void refresh(true)
                          else void control(row, result.action)
                        }}
                      />
                    )}
                  </ListRow>
                )
              })}
            </SettingsList>
          )}
        </Loadable>
      )}
      <ConfirmDialog
        open={!!pending}
        title={t('schedulesConfirm')}
        confirmLabel={t('schedulesConfirm')}
        cancelLabel={t('schedulesCancel')}
        destructive
        busy={saving}
        testIds={{ confirm: 'schedules-archive-confirm', cancel: 'schedules-archive-cancel' }}
        onCancel={() => setPending(undefined)}
        onConfirm={() => {
          const id = pending
          if (!api || !id || saving) return
          const request = captureRequest(lifetime)
          setError(undefined)
          setSaving(true)
          void api
            .archive({ id })
            .then((result) => {
              if (!request.isCurrent()) return
              if ((result as { deleted?: boolean }).deleted === false) throw new Error('archive refused')
              setNotice(t('schedulesArchived'))
              setPending(undefined)
              return refresh()
            })
            .catch((reason: unknown) => {
              if (request.isCurrent()) setError(reason)
            })
            .finally(() => {
              if (request.isCurrent()) setSaving(false)
            })
        }}
      >
        <p>{t('schedulesConfirmBody')}</p>
        {pending && error !== undefined && <SettingsState tone="error">{t('schedulesError')}</SettingsState>}
      </ConfirmDialog>
    </section>
  )
}

/**
 * The session runtime dialog's short list: tasks this session receives or created, with a link to the
 * automation page where they are managed. Hidden until the daemon answers, and when it cannot.
 */
export function SessionSchedules({
  list,
  sessionKey,
  onManage,
}: {
  list(params: { scope: 'session'; sessionKey: string }): Promise<unknown>
  sessionKey: string
  onManage(): void
}) {
  const { t } = useUiText(SETTINGS_NAMESPACE, settingsCatalog)
  const { t: ux } = useUiText(AUTOMATION_NAMESPACE, automationCatalog)
  const [rows, setRows] = useState<ScheduleRow[]>()
  useEffect(() => {
    let current = true
    setRows(undefined)
    void list({ scope: 'session', sessionKey })
      .then((value) => current && setRows(rowsOf(value)))
      .catch(() => undefined)
    return () => {
      current = false
    }
  }, [list, sessionKey])
  if (!rows) return null
  return (
    <SettingsSection
      title={ux('sessionReminders')}
      data-testid="session-schedules"
      actions={
        <Button appearance="ghost" size="small" data-testid="session-schedules-manage" onClick={onManage}>
          {ux('manageAutomation')}
        </Button>
      }
    >
      {rows.length === 0 ? (
        <SettingsState>{ux('sessionRemindersNone')}</SettingsState>
      ) : (
        <SettingsList>
          {rows.map((row) => (
            <ListRow
              key={row.id}
              data-testid="session-schedules-row"
              icon={<Icon name="clock" size={16} />}
              title={row.title}
              description={`${describeSchedule(row.selector, t, ux)}${
                row.nextRunAt === null ? '' : ` · ${t('schedulesNext')} ${when(row.nextRunAt, ux)}`
              }`}
              status={row.status === 'active' ? undefined : <MetaText>{ux(`status.${row.status}`)}</MetaText>}
            />
          ))}
        </SettingsList>
      )}
    </SettingsSection>
  )
}
