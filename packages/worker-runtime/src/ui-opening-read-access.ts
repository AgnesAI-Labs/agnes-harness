import type { HostSession } from '@agnes/host'
import type { SessionCommandFrame } from './frames.js'

const active = new WeakMap<object, AbortSignal>()

/** Only the worker's wire registry binds the opening command to its live signal. */
export function bindUIOpeningRead(frame: SessionCommandFrame, signal: AbortSignal) {
  active.set(frame, signal)
  return () => active.delete(frame)
}

export function projectSessionOpening(
  session: HostSession,
  frame: Pick<SessionCommandFrame, 'params'>,
  signal?: AbortSignal,
) {
  const { surface, maxNodes, maxBytes } = frame.params
  const opts = {
    ...(surface ? { surface } : {}),
    ...(maxNodes === undefined ? {} : { maxNodes: Number(maxNodes) }),
    ...(maxBytes === undefined ? {} : { maxBytes: Number(maxBytes) }),
  } as Parameters<HostSession['projectUIOpening']>[0]
  if (!signal || active.get(frame) !== signal) return session.projectUIOpening(opts)

  const project = session.projectUIOpening as (
    opts: Parameters<HostSession['projectUIOpening']>[0],
    signal: AbortSignal,
  ) => ReturnType<HostSession['projectUIOpening']>
  return project.call(session, opts, signal)
}
