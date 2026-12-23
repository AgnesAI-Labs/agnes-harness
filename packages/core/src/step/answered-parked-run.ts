import { CoreError, type Seq } from '@agnes/core-common/types'
import type { DecisionSnapshot } from '@agnes/extension-api'
import { SessionControls } from '../loop/controls.js'
import { sessionIdentity } from '../loop/scope.js'
import { failDecision } from './decision-evidence.js'
import { ownsAnsweredParkedRun, type SessionImpl } from './session.js'

export { runAnsweredParkedCall } from './session.js'

export type ParkedRunObservers = {
  ready: (signal: AbortSignal) => Promise<void>
  admitted: (seq: Seq) => void | Promise<void>
}

export function busyAnsweredParked(): CoreError {
  return new CoreError('E_LANE_BUSY', 'continuation lane occupied')
}

export async function waitForParkedDispatch(
  session: SessionImpl,
  signal: AbortSignal,
  revision: number,
  ready: ParkedRunObservers['ready'],
): Promise<void> {
  signal.throwIfAborted()
  if (session.closingOrClosed) throw new CoreError('E_CLOSED', 'session closed')
  if (session.contextAbortRevision !== revision) failDecision('STOPPED')
  const stopped = new AbortController()
  const off = session.onCancelled(() => {
    stopped.abort(new CoreError('E_CLOSED', 'continuation dispatch stopped'))
  })
  const waiting = AbortSignal.any([signal, stopped.signal])
  let onAbort!: () => void
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(waiting.reason)
    waiting.addEventListener('abort', onAbort, { once: true })
  })
  try {
    await Promise.race([
      aborted,
      Promise.resolve().then(() => {
        waiting.throwIfAborted()
        const permission = ready(waiting)
        if (typeof permission?.then !== 'function') failDecision('PARKED_DISPATCH_INVALID')
        return Promise.resolve(permission).then((result) => {
          if (result !== undefined) failDecision('PARKED_DISPATCH_INVALID')
        })
      }),
    ])
  } finally {
    off()
    waiting.removeEventListener('abort', onAbort)
  }
}

export function notifyParkedAdmission(admitted: ParkedRunObservers['admitted'], seq: Seq): void {
  // The write is durable. Losing delivery cannot revoke admission or start another run.
  void Promise.resolve()
    .then(() => admitted(seq))
    .catch(() => undefined)
}

type AnsweredParkedScope = { seq: Seq; decisionId: string }
const scopes = new WeakMap<object, AnsweredParkedScope & { lane: string }>()

export function rememberAnsweredParkedScope(session: SessionImpl, scope: AnsweredParkedScope): void {
  scopes.set(sessionIdentity(session), { ...scope, lane: session.lane })
}

export function answeredParkedScope(session: SessionImpl): AnsweredParkedScope | undefined {
  const scope = scopes.get(sessionIdentity(session))
  if (scope?.lane === session.lane && scope.seq === session.op()?.meta.triggerSeq) return scope
}

/** An explicit stop can invalidate its own answer without settling unrelated decisions. */
export function parkedStoppedEvents(session: SessionImpl) {
  const scope = answeredParkedScope(session)
  const events = session.decisions.stoppedEvents()
  return scope
    ? events.filter((row) => (row.data as DecisionSnapshot).handle.id === scope.decisionId)
    : events
}

/** Explicit continuations keep steering input in the inbox, including after rehydration. */
export class AnsweredParkedControls extends SessionControls {
  constructor(private readonly session: SessionImpl) {
    super(session)
  }

  override async claim(itemId?: string) {
    if (ownsAnsweredParkedRun(this.session) || answeredParkedScope(this.session)) return null
    return super.claim(itemId)
  }
}
