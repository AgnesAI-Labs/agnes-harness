import { type ReactNode, useEffect } from 'react'
import { createPortal } from 'react-dom'
import { fallbackT } from './locales/index.js'
import { Toast } from './overlay-toast.js'
import { Banner } from './ui/banner.js'
import { Button } from './ui/button.js'
import { CompletionCheck } from './ui/completion-check.js'
import { useReducedMotion } from './ui/overlay.js'

export type FeedbackAction = { label: string; onSelect(): void; busy?: boolean }
export type OperationFeedback = {
  id: string
  scope: string
  outcome: 'success' | 'error' | 'pending' | 'unknown' | 'partial'
  message: string
  /** Scope is part of the toast; action consequences remain until the owner resolves them. */
  effect?:
    | { kind: 'current-session' | 'next-request' | 'new-sessions'; message: string }
    | {
        kind: 'restart-required' | 'rescan-required' | 'reconnect-required' | 'enable-required'
        message: string
        action?: FeedbackAction
      }
}
export type FeedbackSink = {
  publish(result: OperationFeedback): void
  resolve(scope: string): void
}
let sink: FeedbackSink | undefined
let sequence = 0
/** The application shell installs its sink; presentation never calls business services. */
export function installFeedbackSink(next: FeedbackSink): () => void {
  const previous = sink
  sink = next
  return () => {
    if (sink === next) sink = previous
  }
}
export function publishFeedback(result: OperationFeedback): void {
  sink?.publish(result)
}
export function resolveFeedback(scope: string): void {
  sink?.resolve(scope)
}
export function reportSuccess(scope: string, message: string, effect?: OperationFeedback['effect']): void {
  publishFeedback({
    id: `${scope}:${++sequence}`,
    scope,
    outcome: 'success',
    message,
    ...(effect ? { effect } : {}),
  })
}
export type FeedbackSnapshot = {
  queue: readonly OperationFeedback[]
  notices: readonly OperationFeedback[]
}
export const emptyFeedback: FeedbackSnapshot = { queue: [], notices: [] }
export function actionable(result: OperationFeedback): boolean {
  return (
    !!result.effect &&
    ['restart-required', 'rescan-required', 'reconnect-required', 'enable-required'].includes(
      result.effect.kind,
    )
  )
}
/** Pure queue policy. The shell retains the operation-id set across route changes. */
export function enqueueFeedback(snapshot: FeedbackSnapshot, result: OperationFeedback): FeedbackSnapshot {
  if (result.outcome === 'unknown' || result.outcome === 'error')
    return {
      ...snapshot,
      notices: [...snapshot.notices.filter((item) => item.scope !== result.scope), result],
    }
  if (result.outcome !== 'success') return snapshot
  return {
    /* Repeating one control replaces what is still waiting for it instead of queuing behind it:
       three quick model switches would otherwise show three seconds of stale copy each. */
    queue: [...snapshot.queue.filter((item) => item.scope !== result.scope), result],
    notices: actionable(result)
      ? [...snapshot.notices.filter((item) => item.scope !== result.scope), result]
      : snapshot.notices,
  }
}
export function StatusMessage({
  kind,
  children,
  action,
  ...props
}: {
  kind: 'error' | 'notice' | 'pending' | 'partial'
  children: ReactNode
  action?: FeedbackAction | undefined
  'data-testid'?: string
}) {
  return (
    <Banner
      {...props}
      tone={kind === 'error' ? 'error' : kind === 'notice' || kind === 'partial' ? 'warning' : 'info'}
      action={
        action && (
          <Button loading={!!action.busy} onClick={action.onSelect}>
            {action.label}
          </Button>
        )
      }
    >
      {children}
    </Banner>
  )
}
const settingsSaveScopes = new Set([
  'personalization',
  'memory',
  'session-defaults',
  'permission-defaults',
  'system-prompt',
  'model-slots',
  'interface-implementations',
])

function InlineSettingsFeedback({ onDismiss }: { onDismiss(): void }) {
  const reduced = useReducedMotion()
  useEffect(() => {
    const timer = setTimeout(onDismiss, reduced ? 1600 : 1840)
    return () => clearTimeout(timer)
  }, [onDismiss, reduced])
  const label = fallbackT('ui.settingsSaved')
  return (
    <span className="settings-save-feedback" role="status" data-testid="settings-saved-feedback">
      <CompletionCheck label={label} animated>
        <span aria-hidden="true">{label}</span>
      </CompletionCheck>
    </span>
  )
}

export function FeedbackHost({
  snapshot,
  onDismiss,
  noticeContainer,
}: {
  noticeContainer?: Element | null | undefined
  snapshot: FeedbackSnapshot
  onDismiss(id: string): void
}) {
  const current = snapshot.queue[0]
  const inlineHost =
    current &&
    !current.effect &&
    (current.scope.startsWith('settings:') || settingsSaveScopes.has(current.scope))
      ? document.querySelector('#config[open] [data-settings-feedback-host]')
      : null
  const notices = snapshot.notices.map((result) => {
    const dismissible = result.outcome === 'unknown' || result.outcome === 'error'
    return (
      <StatusMessage
        key={result.scope}
        kind={result.outcome === 'error' ? 'error' : 'notice'}
        data-testid="operation-notice"
        action={
          dismissible
            ? { label: fallbackT('ui.dismiss'), onSelect: () => resolveFeedback(result.scope) }
            : result.effect && 'action' in result.effect
              ? result.effect.action
              : undefined
        }
      >
        {dismissible ? result.message : result.effect?.message}
      </StatusMessage>
    )
  })
  return (
    <>
      {current &&
        (inlineHost ? (
          createPortal(
            <InlineSettingsFeedback key={current.id} onDismiss={() => onDismiss(current.id)} />,
            inlineHost,
          )
        ) : (
          <Toast
            key={current.id}
            open
            duration={3000}
            onDismiss={() => onDismiss(current.id)}
            data-testid="operation-toast"
          >
            {current.message}
            {current.effect && !actionable(current) ? ` ${current.effect.message}` : ''}
          </Toast>
        ))}
      {notices.length > 0 &&
        (noticeContainer ? (
          createPortal(<div className="agh-feedback-notices">{notices}</div>, noticeContainer)
        ) : (
          <div className="agh-feedback-notices">{notices}</div>
        ))}
    </>
  )
}
