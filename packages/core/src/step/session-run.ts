import { CoreError } from '@agnes/core-common/types'
import type { LoopStepOutcome } from '@agnes/extension-api'
import { bestEffort } from '../best-effort.js'
import { isAdmissionEnding, shouldStopLoop } from '../loop/outcome.js'
import { answeredParkedScope } from './answered-parked-run.js'
import { finishAborted } from './control.js'
import { abandonTurn, stepFailure } from './run-failure.js'
import type { SessionImpl, TurnEndReason, TurnOutcome } from './session.js'
import * as turnClock from './time-limit.js'

export type RunOptions = { until: 'turn-end' | 'idle'; signal: AbortSignal }

export async function driveSessionTurns(
  s: SessionImpl,
  { until, signal }: RunOptions,
  revision: number,
  step: () => Promise<LoopStepOutcome>,
  outcome: (reason: TurnEndReason) => TurnOutcome,
  restore?: () => Promise<void>,
): Promise<TurnOutcome> {
  const isolated = answeredParkedScope(s)
  const turn = s.op()?.meta.turn
  const cancelled = () => signal.aborted || s.contextAbortRevision !== revision
  let stopping: Promise<unknown> | undefined
  const stop = () => {
    if (!isolated) return s.abort()
    const op = s.op()
    if (!stopping && op?.meta.triggerSeq === isolated.seq && op.control.status !== 'cancel_requested')
      stopping = s.abort(undefined, turn)
    return stopping ?? Promise.resolve()
  }
  const requestStop = () => {
    if (isolated ? !s.closingOrClosed : signal.reason !== 'closed')
      void stop().catch(bestEffort(s.d.logger, 'session-abort'))
  }
  signal.addEventListener('abort', requestStop, { once: true })
  // A phase edge that reports where it went without writing where it went leaves step() reading
  // the same phase forever. Bound consecutive edges without a committed program-counter change,
  // independently of the optional step budget. Real tool dispatch and model steps advance the
  // counter, so long tasks and large tool batches do not consume this livelock allowance.
  const maxEdges = 64
  let edges = 0
  let cursor = s.lastSeq
  try {
    if (restore) {
      try {
        if (!cancelled() && !s.closingOrClosed) await restore()
      } finally {
        if (cancelled() && !s.closingOrClosed) await stop()
      }
    }
    // A caller whose signal was already aborted never fires the listener. Claim a queued prompt
    // before the first step: a fitted deferred queue throws on that signal before it can claim,
    // and the turn would otherwise come back aborted with the prompt still queued.
    if (!isolated && cancelled() && !s.op() && (await s.acceptInput())) {
      await stop()
      const stopped = await finishAborted(s)
      return outcome(stopped.reason ?? 'aborted')
    }
    // A stopped explicit continuation must settle the stop before it starts a phase.
    if (cancelled()) {
      if (isolated && !s.closingOrClosed) await stop()
      else requestStop()
    }
    for (;;) {
      if (isolated && s.op()?.meta.triggerSeq !== isolated.seq)
        return outcome(s.committedTurnReason ?? 'aborted')
      const nextCursor = s.lastSeq
      if (nextCursor !== cursor) edges = 0
      cursor = nextCursor
      if (++edges > maxEdges) {
        // A bound that throws hands the caller an exception off the declared outcome contract and
        // leaves the turn open with no `turn/end`, which is a state no resume can read. The turn
        // ends on the ledger instead and the invariant row says why it was ended.
        const phase = s.op()?.phase.kind ?? null
        const error = { code: 'E_RELATION', message: `run loop made no progress at phase ${phase}` }
        await s.diag('invariant', { kind: 'run-no-progress', edges, phase })
        if (s.op()) await abandonTurn(s, 'run-no-progress', error)
        return { reason: 'error', lastSeq: s.lastSeq, error }
      }
      // A cancel that arrived while no turn was open (a Stop sent right behind a Send) could only
      // pull the signal: there was no row to mark. The turn exists now, so put the request on the
      // ledger before anything runs under it; step() ends a marked turn without starting more work.
      const open = s.op()
      if (open && s.ac.signal.aborted && !s.closingOrClosed && open.control.status !== 'cancel_requested')
        await stop()
      let out: LoopStepOutcome
      const entered = await turnClock.quietAdmission(s, 'enter')
      if (!entered) return outcome(s.op() ? ((await finishAborted(s)).reason ?? 'aborted') : 'aborted')
      try {
        if (isolated && cancelled() && !s.closingOrClosed) await stop()
        out = await step()
      } catch (err) {
        if (err instanceof CoreError && err.code === 'E_BUDGET' && !s.op()) {
          const reason = err.detail?.reason
          if (isAdmissionEnding(reason)) return outcome(reason)
        }
        if (!s.op() && (err as { code?: string })?.code === 'PARKED')
          return { reason: 'parked', lastSeq: s.lastSeq }
        // `run()` promises an outcome. An exception out of a phase — an extension hook that throws
        // is the reachable case — would otherwise reject and leave the turn and its step open, a
        // state only a resume can clear. The turn ends on the ledger with the failure that ended
        // it, and the diagnostic row keeps the original findable. A direct `step()` call still
        // throws, so a bug is not hidden from whoever is debugging one.
        const phase = s.op()?.phase.kind ?? null
        const error = stepFailure(err)
        // A fail-closed hook or request stage that the cancel cut off throws like a failure, but
        // the user asked for the stop. End the turn as the stop it was, with no invariant row for
        // what the cancel itself caused; if even that cannot be written, the failure path below
        // still records and closes the turn.
        const expired = s.loopScope.takeExpired()
        if (s.ac.signal.aborted && !expired) {
          try {
            await stop()
            const stopped = await finishAborted(s)
            if (stopped.phase === 'terminal') return outcome(stopped.reason ?? 'aborted')
          } catch {
            /* fall through to the failure close */
          }
        }
        await s.diag('invariant', { kind: 'step-threw', phase, message: error.message })
        await abandonTurn(s, 'step-threw', error)
        return { reason: 'error', lastSeq: s.lastSeq, error }
      } finally {
        s.d.quiet?.leave(s.d.quietGroup ?? s.key)
      }
      if (shouldStopLoop(out, isolated ? 'turn-end' : until) && out.outcome !== 'idle')
        return outcome(out.reason ?? 'completed')
      // Idle means no open turn and nothing queued to open one. Looping on would only spin:
      // acceptInput answers false every time, and new input arrives by enqueue then run().
      if (out.outcome === 'idle') return { reason: 'completed', lastSeq: s.lastSeq }
      const op = s.op()
      // Reconciliation gets the boundary before a deferred poll or retry backoff can put this run
      // to sleep. The Host decides whether this point means immediate, step, or turn policy.
      await turnClock.quietAdmission(s, 'step')
      if (out.outcome === 'running' && op?.phase.kind === 'deferred') {
        // A queued/running external job is expected waiting, not an in-process phase livelock.
        // Do not spend the edge guard while the configured delay is pacing real polls; the run's
        // AbortSignal remains the bound for a job that never completes.
        edges--
        await turnClock.waitWithinTurnClock(s, s.preset.deferred.pollMs)
      }
      if (op?.phase.kind === 'inference' && op.phase.gen.status === 'retry_wait') {
        const wait = Date.parse(op.phase.gen.notBefore) - s.d.clock()
        if (wait > 0) await turnClock.waitWithinTurnClock(s, wait)
      }
    }
  } finally {
    signal.removeEventListener('abort', requestStop)
    await turnClock.quietAdmission(s, 'turn')
  }
}
