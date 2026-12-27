import type { HostSession } from '@agnes/host'
import type { SessionCommandFrame } from './frames.js'

type ProjectionMethod = 'projectUI' | 'projectUIPatch'
type Projection<Method extends ProjectionMethod> = (
  ...args: [...Parameters<HostSession[Method]>, signal?: AbortSignal]
) => ReturnType<HostSession[Method]>

const frameKeys = new Set([
  'kind',
  'requestId',
  'sessionKey',
  'method',
  'params',
  'cancellableRead',
  'patchFallback',
])
const active = new WeakMap<
  object,
  Pick<SessionCommandFrame, 'method' | 'sessionKey'> & { signal: AbortSignal }
>()
const isSequence = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

export function isUIPatchRead(frame: SessionCommandFrame): boolean {
  const patch = frame.method === 'projectUIPatch'
  if (!patch && frame.method !== 'projectUI') return false
  const optedIn = Object.hasOwn(frame, 'cancellableRead') && frame.cancellableRead === true
  const fallback = Object.hasOwn(frame, 'patchFallback')
  if (!fallback && (!patch || !optedIn)) return false
  const allowedParams = patch ? ['after', 'upto', 'surface'] : ['upto', 'surface']
  const params = frame.params
  if (
    frame.kind !== 'command' ||
    !optedIn ||
    (patch ? fallback : frame.patchFallback !== true) ||
    Object.keys(frame).some((key) => !frameKeys.has(key)) ||
    !params ||
    typeof params !== 'object' ||
    Array.isArray(params) ||
    Object.keys(params).some((key) => !allowedParams.includes(key))
  )
    throw new Error('invalid UI patch read frame')
  const { after, upto, surface } = params
  if (
    (upto !== undefined && !isSequence(upto)) ||
    (patch && (!isSequence(after) || (upto !== undefined && upto < after))) ||
    (surface !== undefined && typeof surface !== 'string')
  )
    throw new Error('invalid UI patch read frame')
  return true
}

/** Bind only the authenticated worker frame that the cancellation registry actually admits. */
export function bindUIPatchRead(frame: SessionCommandFrame, signal: AbortSignal) {
  const access = { method: frame.method, sessionKey: frame.sessionKey, signal }
  active.set(frame, access)
  return () => {
    if (active.get(frame) === access) active.delete(frame)
  }
}

export function projectSessionUI(
  session: HostSession,
  frame: { method: string; params: SessionCommandFrame['params'] },
  signal?: AbortSignal,
) {
  const { after, upto, surface } = frame.params
  const opts = (surface ? { surface } : {}) as Parameters<HostSession['projectUI']>[1]
  const access = active.get(frame)
  // Core's private implementation accepts a trailing signal. Legacy commands keep their arity.
  const read: [signal?: AbortSignal] =
    access?.method === frame.method && access.sessionKey === session.key && access.signal === signal
      ? [access.signal]
      : []
  if (frame.method === 'projectUIPatch')
    return (session.projectUIPatch as Projection<'projectUIPatch'>)(
      Number(after),
      upto as number | undefined,
      opts,
      ...read,
    )
  return (session.projectUI as Projection<'projectUI'>)(upto as number | undefined, opts, ...read)
}
