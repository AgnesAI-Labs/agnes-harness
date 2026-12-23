import type { WireEvent } from '../../adapter.js'
import { permanentClientError } from '../../retry.js'
import { classifyPiException, invalidBadRequest } from './errors.js'
import { networkEvent, networkFailure } from './network.js'

type AttemptError = Extract<WireEvent, { type: 'error' }>
type TransportFailure = ReturnType<typeof networkFailure>

export function withTransportFailure(
  event: WireEvent,
  failure: TransportFailure,
  status: number | undefined,
): WireEvent {
  if (event.type !== 'error' || event.reason === 'aborted' || !failure) return event
  if (status === 400) return { ...event, ...invalidBadRequest }
  if (permanentClientError(status)) return event
  return { ...event, ...networkEvent(failure) }
}

export function streamException(
  error: unknown,
  failure: TransportFailure,
  status: number | undefined,
  contentSeen: boolean,
  interruption?: { aborted: boolean; message: string },
): AttemptError {
  if (status === 400 && !interruption?.aborted)
    return { type: 'error', reason: 'error', ...invalidBadRequest }
  if (interruption) return deadlineError(interruption.aborted, interruption.message, true)
  const transport = failure ?? networkFailure(error, 'stream')
  if (transport && !permanentClientError(status)) return networkEvent(transport)
  return { type: 'error', reason: 'error', ...classifyPiException(error, status, contentSeen) }
}

export function deadlineError(aborted: boolean, message: string, retryable: boolean): AttemptError {
  return aborted
    ? { type: 'error', reason: 'aborted', code: 'ABORTED', message: 'aborted', retryable: false }
    : { type: 'error', reason: 'error', code: 'TIMEOUT', message, retryable }
}

/** Whitespace can affect error classification without advancing either content timer. */
export function contentProgress(event: WireEvent): 'none' | 'whitespace' | 'visible' {
  if (event.type === 'toolcall_end') return 'visible'
  if (!('delta' in event) || !event.delta.length) return 'none'
  return event.delta.trim() ? 'visible' : 'whitespace'
}

export function retryCommitFailed(error: AttemptError, diagnostic: string): AttemptError {
  return {
    ...error,
    message: `${error.message} (retry ledger commit failed: ${diagnostic})`,
    retryable: false,
  }
}
