import type { SchedulesListParams } from '@agnes/protocol'
import { Field, SettingsInput, SettingsPickerSelect } from '@agnes/web-ui'
import type { ReactNode } from 'react'
import type { ScheduleRow, SessionInfo, Workspace } from './schedule-model.js'
import type { Text } from './schedule-text.js'

export type TaskTarget = 'all' | 'new-session' | 'session'
export type TaskStatus = NonNullable<SchedulesListParams['status']> | 'all'
export function matchesSchedule(
  row: ScheduleRow,
  search: string,
  status: TaskStatus,
  workspace: string,
  sessions: ReadonlyMap<string, SessionInfo>,
) {
  if (search.trim() && !(row.title + '\n' + row.prompt).toLowerCase().includes(search.trim().toLowerCase()))
    return false
  const cwd = row.target.kind === 'new-session' ? row.target.cwd : sessions.get(row.target.sessionKey)?.cwd
  // Unknown session labels do not erase an authoritative server-side workspace match.
  if (workspace && cwd !== undefined && cwd !== workspace) return false
  if (status === 'failed') return row.runs.at(-1)?.outcome === 'failed'
  if (status === 'needs_attention')
    return row.runs.some((run) => ['waiting_approval', 'needs_attention'].includes(run.outcome))
  return status === 'all' || row.status === status
}

export function ScheduleFilters({
  search,
  status,
  workspace,
  workspaces,
  target,
  children,
  onSearch,
  onStatus,
  onWorkspace,
  onTarget,
  ux,
}: {
  search: string
  status: TaskStatus
  workspace: string
  workspaces: readonly Workspace[]
  target: TaskTarget
  children?: ReactNode
  onSearch(value: string): void
  onStatus(value: TaskStatus): void
  onWorkspace(value: string): void
  onTarget(value: TaskTarget): void
  ux: Text
}) {
  const value = target !== 'all' ? `target:${target}` : workspace ? `workspace:${workspace}` : status
  const selectFilter = (value: string) => {
    onWorkspace(value.startsWith('workspace:') ? value.slice('workspace:'.length) : '')
    onTarget(value === 'target:session' ? 'session' : value === 'target:new-session' ? 'new-session' : 'all')
    onStatus(value.includes(':') ? 'all' : (value as TaskStatus))
  }
  return (
    <div className="automation-toolbar" data-testid="schedules-toolbar">
      <Field label={ux('taskSearch')}>
        <SettingsInput
          data-testid="schedules-search"
          aria-label={ux('taskSearch')}
          type="search"
          maxLength={256}
          value={search}
          onChange={(event) => onSearch(event.target.value)}
        />
      </Field>
      <Field label={ux('taskStatus')} data-filtered={value !== 'all'}>
        <SettingsPickerSelect
          data-testid="schedules-status-filter"
          aria-label={ux('taskStatus')}
          value={value}
          onChange={(event) => selectFilter(event.target.value)}
        >
          {['all', 'active', 'paused', 'ended', 'archived', 'failed', 'needs_attention'].map((value) => (
            <option key={value} value={value}>
              {ux(`filterStatus.${value}`)}
            </option>
          ))}
          <optgroup label={ux('filterLabel')}>
            <option value="target:new-session">{ux('filterNew')}</option>
            <option value="target:session">{ux('filterSession')}</option>
          </optgroup>
          {workspaces.length > 0 && (
            <optgroup label={ux('workspace')}>
              {workspaces.map((item) => (
                <option key={item.path} value={`workspace:${item.path}`}>
                  {item.name}
                </option>
              ))}
            </optgroup>
          )}
        </SettingsPickerSelect>
      </Field>
      {children}
    </div>
  )
}
