import type { UITurn } from '@agnes/protocol'
import { Disclosure } from '../../ui/disclosure.js'
import type { ConversationMessagesProps } from './context.js'

export type RetryGroup = NonNullable<UITurn['modelRetries']>[number]

export function ModelRetryRow({
  retry,
  receiving,
  now,
  status,
  hidden,
  t,
}: {
  retry: RetryGroup
  receiving: boolean
  now: number
  status: UITurn['status']
  hidden: boolean
  t: ConversationMessagesProps['t']
}) {
  const last = retry.attempts.at(-1)
  if (!last) return null
  const pending = !retry.outcome && !receiving && status === 'running'
  const remaining = Math.min(last.delayMs, Math.max(0, retry.retryAt - now))
  let label = t('turn.retry.done')
  if (pending) label = t(remaining ? 'turn.retry.waiting' : 'turn.retry.running')
  else if (retry.outcome === 'aborted' || (!retry.outcome && status === 'cancelled'))
    label = t('turn.retry.cancelled')
  else if (retry.outcome === 'error' || (!retry.outcome && status === 'failed'))
    label = t('turn.retry.failed')
  const duration = pending ? remaining : last.delayMs
  const seconds = duration > 0 ? Math.max(1, Math.round(duration / 1000)) : 0
  return (
    <Disclosure
      variant="plain"
      className="turn-process-body model-retry"
      data-testid="model-retry"
      hidden={hidden}
      summary={
        <span>
          {label} ({last.attempt}/{last.maxRetries})
          {seconds > 0 && ` · ${t('turn.duration.s', { n: seconds })}`}
        </span>
      }
    >
      {retry.attempts.map(({ attempt, delayMs, code, status, message, requestId }) => {
        const cause = t(
          code === 'RATE_LIMIT'
            ? 'turn.retry.rateLimit'
            : code === 'TIMEOUT'
              ? 'turn.retry.timeout'
              : 'turn.retry.transport',
        )
        const reason = status ? `HTTP ${status} · ${cause}` : cause
        return (
          <div key={attempt} className="model-retry-detail">
            <div>
              {retry.attempts.length > 1 && `(${attempt}/${last.maxRetries}) `}
              {t('turn.retry.delay', { delay: t('turn.duration.ms', { n: delayMs }) })}
            </div>
            <div>{t('turn.retry.reason', { reason })}</div>
            {message && <div>{t('turn.error.providerNote', { note: message })}</div>}
            {requestId && <div>{t('turn.retry.requestId', { requestId })}</div>}
          </div>
        )
      })}
    </Disclosure>
  )
}
