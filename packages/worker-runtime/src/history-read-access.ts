import type { HostSession } from '@agnes/host'
import type { SessionCommandFrame } from './frames.js'

type HistoryReadAccess = { reader?: string; signal: AbortSignal }

const uuidV4 = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i
const active = new WeakMap<object, HistoryReadAccess>()

export function parseHistoryCutReader(frame: SessionCommandFrame): string | undefined {
  if (!Object.hasOwn(frame, 'historyCutReader')) return
  const reader = frame.historyCutReader
  if (
    !Object.hasOwn(frame, 'cancellableRead') ||
    frame.cancellableRead !== true ||
    typeof reader !== 'string' ||
    reader.length !== 36 ||
    !uuidV4.test(reader)
  )
    throw new Error('invalid history cut reader frame')
  return reader
}

/** Only the private wire registry can bind history access to a command and its live read signal. */
export function bindHistoryRead(frame: SessionCommandFrame, signal: AbortSignal, reader?: string) {
  active.set(frame, reader === undefined ? { signal } : { reader, signal })
  return () => active.delete(frame)
}

export function projectSessionHistory(
  session: HostSession,
  frame: Pick<SessionCommandFrame, 'params'>,
  signal?: AbortSignal,
) {
  const { cut, beforeIndex, surface, limit, maxBytes } = frame.params
  const opts = {
    ...(surface ? { surface } : {}),
    ...(limit === undefined ? {} : { limit: Number(limit) }),
    ...(maxBytes === undefined ? {} : { maxBytes: Number(maxBytes) }),
  } as Parameters<HostSession['projectUIHistory']>[2]
  const access = active.get(frame)
  if (!access || access.signal !== signal)
    return session.projectUIHistory(Number(cut), Number(beforeIndex), opts)
  if (
    !Number.isSafeInteger(cut) ||
    !Number.isSafeInteger(beforeIndex) ||
    (limit !== undefined && !Number.isSafeInteger(limit)) ||
    (maxBytes !== undefined && !Number.isSafeInteger(maxBytes)) ||
    (surface !== undefined && typeof surface !== 'string')
  )
    throw new Error('invalid history read params')

  // Core exposes this fourth argument only to trusted server-side reads.
  const project = session.projectUIHistory as (
    ...args: [...Parameters<HostSession['projectUIHistory']>, HistoryReadAccess]
  ) => ReturnType<HostSession['projectUIHistory']>
  return project.call(session, Number(cut), Number(beforeIndex), opts, access)
}
