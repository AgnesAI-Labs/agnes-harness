import { Button } from '@agnes/web-ui'

export type ScheduleAction = 'run' | 'pause' | 'resume'
export type ScheduleControlResult =
  | { id: string; action: ScheduleAction; error: unknown }
  | { id: string; action: 'run'; requested: true }

export function ScheduleControlFeedback({
  result,
  message,
  actionLabel,
  busy,
  onAction,
}: {
  result: ScheduleControlResult | undefined
  message: string
  actionLabel: string
  busy: boolean
  onAction: () => void
}) {
  const failed = result && 'error' in result
  return (
    <div className="automation-control-feedback" data-failed={failed || undefined}>
      <span
        role="status"
        data-testid={failed ? 'schedules-error' : result ? 'schedules-run-requested' : undefined}
      >
        {message}
      </span>
      {failed && (
        <Button appearance="link" size="small" disabled={busy} onClick={onAction}>
          {actionLabel}
        </Button>
      )}
    </div>
  )
}
