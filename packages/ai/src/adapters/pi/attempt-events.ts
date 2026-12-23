import type { WireEvent } from '../../adapter.js'
import { permanentClientError } from '../../retry.js'
import { classifyPiException, invalidBadRequest } from './errors.js'
import { networkEvent, type networkFailure } from './network.js'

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
): AttemptError {
  if (failure && !permanentClientError(status)) return networkEvent(failure)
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
