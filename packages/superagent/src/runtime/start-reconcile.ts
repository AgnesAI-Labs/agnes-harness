/**
 * The reconcile of a start: every Session is read first, while they are still refused, then they are guarded, then each
 * is reconciled from what was read. After a hard kill the daemon refuses to load a Session until the lease of the writer
 * that held it lapses; such a Session is read and reconciled again after each pause of the start's schedule, and only
 * such a Session. One reconciled already is never reconciled again: that would cancel the turn its reconcile started.
 */
import type { SessionAdapter } from './contracts.js'

type SessionState = Awaited<ReturnType<SessionAdapter['state']>>
type Step = 'read' | 'reconcile'

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** Whether `error` is the daemon's refusal of a Session whose earlier writer still holds its lease, which lapses. */
export function leaseHeld(error: unknown): boolean {
  const failure = error as { code?: unknown; data?: { code?: unknown } } | undefined
  return (failure?.data?.code ?? failure?.code) === 'E_WRITER_LEASE'
}

/** Resolves after `ms`, or at once when `signal` aborts. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
  })
}

export interface StartReconcile {
  ids: readonly string[]
  read(sessionId: string): Promise<SessionState>
  /** Guards the Sessions: after they were read, before any of them is acted on. */
  guard(): void
  reconcile(sessionId: string, state: SessionState): Promise<void>
  /** The pauses before each new try of a refused Session; it is given up after the last. */
  delays: readonly number[]
  /** Aborts when Superagent stops, which ends a pause. */
  signal: AbortSignal
  stopped(): boolean
  warn(text: string): void
}

/**
 * Reads, guards and reconciles the Sessions of a start, trying a refused one again (see above); any other failure, and a
 * refusal that outlasts the pauses, is warned about and the Session left alone. False once Superagent stops.
 */
export async function reconcileStart(o: StartReconcile): Promise<boolean> {
  /** The Sessions refused while a lease holds, with their last failure. */
  const refused = new Map<string, { step: Step; error: unknown }>()
  const warn = (id: string, step: Step, error: unknown) =>
    o.warn(`Superagent could not ${step} session ${id}: ${message(error)}`)
  const failed = (id: string, step: Step, error: unknown) => {
    if (leaseHeld(error)) refused.set(id, { step, error })
    else warn(id, step, error)
  }
  const states = new Map<string, SessionState>()
  for (const id of o.ids) {
    if (o.stopped()) return false
    try {
      states.set(id, await o.read(id))
    } catch (error) {
      failed(id, 'read', error)
    }
  }
  if (o.stopped()) return false
  o.guard()
  for (const [id, state] of states) {
    if (o.stopped()) return false
    try {
      await o.reconcile(id, state)
    } catch (error) {
      failed(id, 'reconcile', error)
    }
  }
  for (const delay of o.delays) {
    if (!refused.size) break
    await pause(delay, o.signal)
    for (const id of [...refused.keys()]) {
      if (o.stopped()) return false
      refused.delete(id)
      let step: Step = 'read'
      try {
        const state = await o.read(id)
        step = 'reconcile'
        await o.reconcile(id, state)
      } catch (error) {
        failed(id, step, error)
      }
    }
  }
  if (o.stopped()) return false
  for (const [id, { step, error }] of refused) warn(id, step, error)
  return true
}
