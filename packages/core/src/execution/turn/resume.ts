import { type OpStateObj, withPhase } from '@agnes/core-common/step/op-state'
import type { EventInput, Seq } from '@agnes/core-common/types'
import { isNestedCall } from '@agnes/core-ledger'
import { scanAll } from '@agnes/core-ledger/log/scan-pages'
import type { EffectNode } from '@agnes/core-ledger/reduce/state'
import { reconcileInferenceTreeCost } from '../../child/recovered-spend.js'
import { releaseAbandonedTakeover } from '../../loop/background-takeover-hold.js'
import { spentOverflowResend } from '../../loop/overflow-recovery.js'
import { anySideCallInFlight, settleSideCalls } from '../../loop/side-call-receipts.js'
import { paidEffectsSince } from '../../orchestrator/context-paid-attempt.js'
import { closeTurn } from '../../step/control.js'
import type { SessionImpl } from '../../step/session.js'
import { requestTimeout } from '../../step/time-limit.js'
import { interruptedRequestNote } from './inference-failure.js'
import { failureNotes } from './nested-note.js'
import {
  interruptedClosers,
  interruptedInferenceCost,
  interruptedSideCallRows,
  resumeToolEffect,
} from './resume-closers.js'

export { setCallsCompleted } from './resume-closers.js'

export type ResumeMode = 'continue' | 'close'
export type ResumeAction =
  | 'rerun'
  | 'rerun-idempotent'
  | 'unknown'
  | 'retry'
  | 'error'
  | 'aborted'
  | 'poll'
  | 'settle'
export type ResumeReport = {
  state: 'idle' | 'resumed'
  phase?: string
  actions: Array<{ effectId: string; action: ResumeAction }>
}

async function recoverInference(
  s: SessionImpl,
  cur: OpStateObj,
  root: EffectNode,
  stepEnd: () => EventInput[],
): Promise<ResumeAction> {
  const { cost, output } = await interruptedInferenceCost(s, root)
  if (cur.control.status === 'cancel_requested') {
    await s.transition(
      [cost, s.ev('effect/settled', { effectId: root.effectId, outcome: 'aborted' }), ...stepEnd()],
      withPhase(cur, {
        kind: 'failure_drain',
        error: { code: 'ABORTED', message: 'cancelled before the process died' },
        provenance: { kind: 'inference', seq: root.intentSeq },
      }),
    )
    return 'aborted'
  }
  // A phase that is not an inference holding a pending inference effect is a broken counter.
  // Defaulting the attempt to 0 would silently hand back a full retry budget and let a wedged
  // route be retried for ever, so the gap is recorded and the budget is treated as spent.
  const attempt = cur.phase.kind === 'inference' ? cur.phase.gen.attempt : undefined
  if (attempt === undefined)
    await s.diag('invariant', {
      kind: 'resume-attempt-unknown',
      effectId: root.effectId,
      phase: cur.phase.kind,
    })
  const [closing] = await s.d.log.scan({
    type: 'x/core/closing-request',
    lane: s.lane,
    fromSeq: cur.meta.triggerSeq,
    toSeq: root.intentSeq,
    limit: 1,
  })
  const closingReason = (closing?.data as { reason?: string } | undefined)?.reason
  if (closingReason === 'max_steps' || closingReason === 'deadline') {
    if (closingReason === 'deadline') await requestTimeout(s)
    const live = s.op() ?? cur
    await s.transition(
      [cost, s.ev('effect/settled', { effectId: root.effectId, outcome: 'error' }), ...stepEnd()],
      withPhase(live, { kind: 'checkpoint', continuation: 'may_finish', triggerSeq: cur.meta.triggerSeq }),
    )
    return 'error'
  }
  if (
    attempt !== undefined &&
    attempt + 1 < s.preset.model.retry.maxAttempts &&
    !(await spentOverflowResend(s, cur.meta.triggerSeq, root.intentSeq))
  ) {
    await s.transition(
      [
        cost,
        s.ev('effect/settled', { effectId: root.effectId, outcome: 'error' }),
        ...(output > 0 ? [interruptedRequestNote(s, 'INTERRUPTED')] : []),
        ...stepEnd(),
      ],
      withPhase(cur, { kind: 'inference', gen: { status: 'ready', attempt: attempt + 1 } }),
    )
    return 'retry'
  }
  await s.transition(
    [cost, s.ev('effect/settled', { effectId: root.effectId, outcome: 'error' }), ...stepEnd()],
    withPhase(cur, {
      kind: 'failure_drain',
      error: { code: 'INTERRUPTED', message: 'inference interrupted; retries exhausted' },
      provenance: { kind: 'inference', seq: root.intentSeq },
    }),
  )
  return 'error'
}

/**
 * Reconciles what the ledger says was in flight when the process died. It reads the program counter
 * and the effects that were announced and never settled; it never folds history back, because the
 * rows are the history and a resume that rewrote them would be deciding what happened rather than
 * reading it.
 *
 * Each root effect is answered by the replay policy its tool declared, and an inference by the
 * retry budget the counter carries; media and side calls are never replayed, and settle as unknown.
 * What the effects have in common is the step: `runInference`
 * opens one unconditionally, and the relation check refuses a second `step/start` while the first is
 * still held - so every exit that does not hand the step on to the tools phase closes it here, in
 * the same transaction as the settlement. Missing that close is what made a session killed
 * mid-inference unresumable: the next `step()` threw, and the turn was repaired away instead of
 * continued.
 */
export async function resumeSession(s: SessionImpl, o: { mode?: ResumeMode } = {}): Promise<ResumeReport> {
  const op = s.op()
  await reconcileInferenceTreeCost(s, op?.meta.triggerSeq)
  if (!op) return { state: 'idle', actions: [] }
  if (o.mode === 'close') return closeInterrupted(s)
  await s.rehydrateTurn(op)
  const actions: ResumeReport['actions'] = []
  // Read afresh at each use rather than once at the top, the way `closeTurn` reads it: a branch that
  // has already closed the step must not be followed by one that writes a second close for it.
  const stepEnd = (): EventInput[] => {
    const open = s.state.openStep.get(s.lane)
    return open ? [s.ev('step/end', { turn: open.turn, step: open.step })] : []
  }
  for (const root of s.pendingEffects()) {
    const cur = s.op()
    if (!cur) break
    if (root.kind === 'inference') {
      actions.push({ effectId: root.effectId, action: await recoverInference(s, cur, root, stepEnd) })
      await reconcileInferenceTreeCost(s, cur.meta.triggerSeq)
      continue
    }
    if (root.kind === 'media') {
      // Auxiliary media may already have crossed the provider boundary. Its durable contract is
      // never-replay, so recovery records the unknown outcome without inventing a zero-cost row or
      // routing it through the primary inference retry budget. Any observed spend remains owned by
      // the auxiliary terminal transaction and therefore keeps purpose=media.
      await s.transition([s.ev('effect/settled', { effectId: root.effectId, outcome: 'unknown' })], cur)
      actions.push({ effectId: root.effectId, action: 'unknown' })
      continue
    }
    if (root.kind === 'side-call') {
      // Like media, a side call is never replayed and never goes through the primary inference
      // retry budget, so the phase and its attempt counter stay as they were. The step is not this
      // effect's: it is left open for the phase that owns it.
      await s.transition(await interruptedSideCallRows(s, root), cur)
      actions.push({ effectId: root.effectId, action: 'unknown' })
      continue
    }
    if (root.kind === 'tool' && root.tool) {
      await resumeToolEffect(s, cur, root, root.tool, actions)
      continue
    }
    if (root.kind === 'compaction') {
      const outcome = (await paidEffectsSince(s, root.intentSeq)).has(root.effectId) ? 'unknown' : 'error'
      await s.transition(
        [s.ev('effect/settled', { effectId: root.effectId, outcome })],
        cur.phase.kind === 'compaction' ? withPhase(cur, cur.phase.resumeAfter as OpStateObj['phase']) : cur,
      )
      if (outcome === 'error') await releaseAbandonedTakeover(s)
      await s.diag('compaction-failed', { effectId: root.effectId, reason: 'interrupted' })
      actions.push({ effectId: root.effectId, action: outcome })
      continue
    }
    // A kind with no replay rule - a submitted job is the one that exists - is left outstanding and
    // reported. Settling it would put an outcome on the ledger that nobody observed; polling it is
    // the deferred phase's work, not the resume's.
    actions.push({ effectId: root.effectId, action: 'poll' })
  }
  const phase = s.op()?.phase.kind
  return { state: 'resumed', ...(phase ? { phase } : {}), actions }
}

/**
 * The other resume mode: not a continuation, a closing. Every effect still open anywhere in the
 * turn - inference, tool, compaction, job, and each still-pending child under any of them - is
 * settled in place (an inference-kind node as `error`, after its durable-output cost estimate; a
 * tool-kind node as `unknown`, with its own `TOOL_OUTCOME_UNKNOWN` closer, for the same reason a
 * plain resume writes one; a side-call node as `unknown`, after its estimated cost row). A call that
 * had not even reached that far - still `planned` or `awaiting_approval` in the batch, with no
 * `effect/intent` on the ledger at all - gets `TOOL_NOT_STARTED` instead: there is no effect to
 * settle, only a call to close. All of it lands
 * in the one transaction `endTurn` writes: the settlements, the synthesized results, the step's own
 * close if one was open, and `turn/end` tombstoning `op.state`. A live step failure supplies its
 * original error and ends as `error`; an explicit recovery close ends as `interrupted`. Nothing
 * here is resumed and nothing is re-run; a session closed this way is done, not paused.
 */
export async function closeInterrupted(
  s: SessionImpl,
  error?: { code: string; message: string },
): Promise<ResumeReport> {
  const op = s.op()
  if (!op) return { state: 'idle', actions: [] }
  // Freeze inference first so it cannot settle separately while live side calls drain.
  if (error) await s.drainFailureReceipts(true)
  if (anySideCallInFlight(s)) await settleSideCalls(s, s.opSeq())
  if (error) await s.drainFailureReceipts()
  const events: EventInput[] = []
  const actions: ResumeReport['actions'] = []
  const priorResults = await scanAll((q) => s.d.log.scan(q), {
    fromSeq: op.meta.triggerSeq,
    toSeq: s.lastSeq,
    type: 'tool/result',
    lane: s.lane,
  })
  const closedCalls = new Set(
    priorResults.map((row) => (row.data as { toolUseId?: unknown } | null)?.toolUseId).filter(Boolean),
  )
  const callRows = await scanAll((q) => s.d.log.scan(q), {
    fromSeq: op.meta.triggerSeq,
    toSeq: s.lastSeq,
    type: 'tool/call',
    lane: s.lane,
  })
  const { settle, unknownCalls, stateCalls } = interruptedClosers(
    s,
    op,
    callRows,
    closedCalls,
    events,
    actions,
  )
  // Read estimates before assembling the single terminal transaction, including nested effects.
  const sideCallRows = new Map<string, EventInput[]>()
  const inferenceCosts = new Map<string, EventInput>()
  const readCosts = async (n: EffectNode): Promise<void> => {
    for (const c of n.children) await readCosts(c)
    if (n.kind === 'side-call') sideCallRows.set(n.effectId, await interruptedSideCallRows(s, n))
    if (n.kind === 'inference')
      inferenceCosts.set(
        n.effectId,
        s.inferenceFailureSettlements.get(n.effectId)?.cost ?? (await interruptedInferenceCost(s, n)).cost,
      )
  }
  for (const root of s.pendingEffects()) await readCosts(root)
  settle(sideCallRows, inferenceCosts, await paidEffectsSince(s, op.meta.triggerSeq))
  // Nothing reads a result once the session closes. A nested call closed as unknown gets the
  // unknown note; an outer one, the nested calls that had already written under it. The closers in
  // `events` are not on the ledger yet, so the list holds only nested calls that settled before.
  const rows = new Map(
    callRows.map((row) => [(row.data as { toolUseId?: unknown } | null)?.toolUseId, row.data]),
  )
  for (const c of unknownCalls) {
    // The batch state also knows a call made in an earlier turn (an approval continuation's).
    const row = (rows.get(c.toolUseId) ?? stateCalls.get(c.toolUseId)) as
      | { depth?: number; parentEffectId?: string }
      | undefined
    const nested = isNestedCall(row)
    // An outer call closed without a known effect has nothing to list under it.
    const effectId = c.effectId ?? (nested ? '' : undefined)
    if (effectId === undefined) continue
    events.push(
      ...(await failureNotes(
        s,
        { name: c.name, effectId, nested, parentEffectId: row?.parentEffectId },
        'TOOL_OUTCOME_UNKNOWN',
      )),
    )
  }
  events.push(
    s.ev('x/core/resume-closed', { turn: op.meta.turn, effects: actions.length }, { ignorable: true }),
  )
  const committedCosts = new Map<string, Seq>()
  await closeTurn(s, error ? 'error' : 'interrupted', {
    sideCallsDrained: true,
    events: (nextSeq) => {
      // A bounded drain may leave a producer running. Recheck under the terminal writer lock: a
      // side call that settled while recovery read its binding must not get a second settlement.
      const rows = events.filter((row) => {
        const effectId = (row.data as { effectId?: string } | null)?.effectId
        return !effectId || !sideCallRows.has(effectId) || s.state.pendingEffects.has(effectId)
      })
      for (const [effectId, cost] of inferenceCosts) {
        const index = rows.indexOf(cost)
        if (index >= 0) committedCosts.set(effectId, nextSeq + index)
      }
      return rows
    },
    ...(error ? { error } : {}),
  })
  for (const [effectId, seq] of committedCosts) {
    const settlement = s.inferenceFailureSettlements.get(effectId)
    s.inferenceFailureSettlements.delete(effectId)
    const cost = inferenceCosts.get(effectId)
    if (cost) await settlement?.committed(cost, seq)
  }
  await reconcileInferenceTreeCost(s, op.meta.triggerSeq)
  return { state: 'resumed', phase: 'terminal', actions }
}
