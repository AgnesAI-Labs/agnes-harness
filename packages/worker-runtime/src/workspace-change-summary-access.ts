import { rpcError, type SessionWorkspaceChangeSummaryParams } from '@agnes/protocol'
import type { SessionCommandFrame } from './frames.js'

type Mode = SessionWorkspaceChangeSummaryParams['mode']
const frameKeys = ['kind', 'requestId', 'sessionKey', 'method', 'params', 'cancellableRead']
const registrations = new WeakMap<object, { sessionKey: string; signal: AbortSignal; mode: Mode }>()

export function parseWorkspaceChangeSummaryMode(frame: SessionCommandFrame): Mode {
  const params = frame.params
  if (
    frame.kind !== 'command' ||
    frame.cancellableRead !== true ||
    Reflect.ownKeys(frame).length !== frameKeys.length ||
    frameKeys.some((key) => !Object.hasOwn(frame, key)) ||
    !params ||
    typeof params !== 'object' ||
    Reflect.ownKeys(params).length !== 1 ||
    !Object.hasOwn(params, 'mode') ||
    (params.mode !== 'count' && params.mode !== 'marks')
  )
    throw rpcError('INVALID_PARAMS')
  return params.mode
}

export function bindWorkspaceChangeSummary(frame: SessionCommandFrame, signal: AbortSignal, mode: Mode) {
  const entry = { sessionKey: frame.sessionKey, signal, mode }
  registrations.set(frame, entry)
  return () => {
    if (registrations.get(frame) === entry) registrations.delete(frame)
  }
}

export function requireWorkspaceChangeSummary(
  frame: Pick<SessionCommandFrame, 'params'>,
  sessionKey: string,
  signal: AbortSignal | undefined,
) {
  const entry = registrations.get(frame)
  if (!entry || entry.sessionKey !== sessionKey || entry.signal !== signal) throw rpcError('INVALID_PARAMS')
  entry.signal.throwIfAborted()
  return entry
}
