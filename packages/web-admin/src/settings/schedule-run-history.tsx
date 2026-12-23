import { Icon, MetaText, SettingsDetails, StatusDot, Tag } from '@agnes/web-ui'
import type { ScheduleRun } from './schedule-model.js'
import { moment, reasonText, runDuration, type Text } from './schedule-text.js'

/** The session a run happened in, opened in the workbench. */
export const sessionHref = (key: string) => `/?session=${encodeURIComponent(key)}`

/** Exceptions are tags; a run that went through is a quiet dot and a word. */
export function OutcomeTag({ run, ux }: { run: ScheduleRun; ux: Text }) {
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

export function RunHistory({ runs, ux }: { runs: readonly ScheduleRun[]; ux: Text }) {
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
