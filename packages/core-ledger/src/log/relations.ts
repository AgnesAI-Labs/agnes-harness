import { CoreError, type Event, type PreparedEvent, type Seq } from '@agnes/core-common/types'
import { type DecisionSnapshot, isRetiredOutcomeDecision } from '@agnes/protocol'
import { type SurfaceCache, validateReplace } from '../project/surface.js'
import { reduce } from '../reduce/reducer.js'
import { type LedgerState, MAINTENANCE_LANE } from '../reduce/state.js'
import type { StateTracker } from '../reduce/tracker.js'
import { backgroundAppendAllowed } from './background-authority.js'
import type { SessionLogImpl } from './session-log.js'
import type { OpWrite } from './storage.js'

/** Rows that only make sense inside an open turn on their lane. */
const IN_TURN = new Set([
  'step/start',
  'step/end',
  'tool/call',
  'tool/result',
  'request/header',
  'request/sent',
  'effect/intent',
  'effect/settled',
  'assistant/message',
  'assistant/output',
  'plan.items',
  'verifier/signal',
  'repair/decision',
  'format/deviation',
  'x/core/op-mark',
])

/**
 * Rows the maintenance lane may write with no turn open. A maintenance call is an effect of the
 * session, not of a turn: its intent and settlement are the only in-turn rows it needs.
 */
const MAINTENANCE_EFFECTS = new Set(['effect/intent', 'effect/settled'])

/** Codes that mark a synthetic result written to close a call whose outcome nobody observed. */
const CLOSER_CODES = new Set(['TOOL_NOT_STARTED', 'TOOL_OUTCOME_UNKNOWN'])

/** A row on its way to storage still has no seq; one already stored has. Both are checkable. */
type CheckedEvent = PreparedEvent & { seq?: Seq | undefined }

/**
 * Checks a batch against the state it will be appended to. The batch is simulated in order, so a row
 * may rely on one earlier in the same batch, and a rejection stops the whole batch before anything is
 * written. Rows are numbered from the state under check when storage has not numbered them yet.
 *
 * `opLanes` are the lanes that hold a program-counter cell once the batch is committed. With it, an
 * open turn and a cell are required on the same lanes after the batch; a caller that only simulates
 * rows leaves it out and that pairing is not checked.
 */
export function checkRelations(
  batch: readonly CheckedEvent[],
  start: LedgerState,
  surfaces?: Map<string, SurfaceCache>,
  opLanes?: ReadonlySet<string>,
  allowBackground = true,
): void {
  let s = start
  for (const e of batch) {
    const lane = e.lane ?? 'main'
    const d = e.data as Record<string, unknown> | null
    // A row storage has not numbered yet is given the number it would be committed at, so both the
    // simulation and the rejection detail name a row the caller can find in the batch it handed in.
    const seq = e.seq ?? s.lastSeq + 1
    const turn = s.openTurn.get(lane)
    if (e.type === 'turn/start' && turn)
      throw new CoreError('E_LANE_BUSY', 'turn already open', { lane, seq })
    // Stored continuations still go through the original reducer checks. Never
    // use a historical question to authorize a new turn or answer.
    if (e.seq === undefined && e.type === 'turn/start') {
      const id = (d?.continues as { requestId?: unknown } | undefined)?.requestId
      const original = typeof id === 'string' ? s.registers.decisionStates.get(id)?.value : undefined
      if (original && isRetiredOutcomeDecision(original.request))
        throw new CoreError('E_RELATION', 'retired decision cannot resume a turn')
    }
    const backgroundSideCall =
      allowBackground &&
      e.origin === 'system' &&
      e.trust === 'trusted' &&
      ((e.type === 'effect/intent' &&
        d?.kind === 'side-call' &&
        batch.some((row) => {
          const data = row.data as {
            binding?: { effectId?: string }
            audit?: {
              caller?: string
              source?: { turn: number; startSeq: number; endSeq: number; lastAssistantSeq: number }
            }
          }
          const source = data.audit?.source
          const completed = source && s.completedTurns.get(source.endSeq)
          return (
            row.type === 'x/core/side-call-intent' &&
            row.origin === 'system' &&
            row.trust === 'trusted' &&
            (row.lane ?? 'main') === lane &&
            data.binding?.effectId === d.effectId &&
            typeof data.audit?.caller === 'string' &&
            completed?.lane === lane &&
            completed.turn === source?.turn &&
            completed.startSeq === source?.startSeq &&
            completed.lastAssistantSeq === source?.lastAssistantSeq
          )
        })) ||
        (e.type === 'effect/settled' &&
          s.pendingEffects.get(String(d?.effectId))?.kind === 'side-call' &&
          s.pendingEffects.get(String(d?.effectId))?.lane === lane))
    const detachedIntent =
      e.type === 'effect/intent' &&
      batch.some(
        (row) =>
          row.type === 'x/core/side-call-intent' &&
          (row.data as { binding?: { effectId?: string }; audit?: { source?: unknown } }).binding
            ?.effectId === d?.effectId &&
          (row.data as { audit?: { source?: unknown } }).audit?.source !== undefined,
      )
    if (detachedIntent && !backgroundSideCall)
      throw new CoreError('E_RELATION', 'Background effect source or writer claim is invalid')
    if (
      IN_TURN.has(e.type) &&
      !turn &&
      !backgroundSideCall &&
      !(lane === MAINTENANCE_LANE && MAINTENANCE_EFFECTS.has(e.type))
    )
      throw new CoreError('E_RELATION', `${e.type} outside an open turn`, { lane, seq })
    if (e.type === 'step/start') {
      if (s.openStep.has(lane)) throw new CoreError('E_RELATION', 'step already open', { lane, seq })
      // The expected number comes from the last step opened, not from the open-step map: that map is
      // empty once step/end has closed the step, and reading it would number every second step of a
      // turn back to 1.
      const expected = (s.lastStep.get(lane) ?? 0) + 1
      if (Number(d?.step) !== expected)
        throw new CoreError('E_RELATION', `step ${String(d?.step)} ≠ expected ${expected}`, { lane, seq })
    }
    if (e.type === 'decision/state') {
      const consumption = d?.consumption as { effectId: string | null } | null
      const previous = s.registers.decisionStates.get(String((d?.handle as { id?: string })?.id))?.value
      const next = e.data as DecisionSnapshot
      if (e.seq === undefined && !previous && next?.request?.spec && isRetiredOutcomeDecision(next.request))
        throw new CoreError('E_RELATION', 'retired decision cannot be created')
      if (e.seq === undefined && previous && isRetiredOutcomeDecision(previous.request)) {
        // Expiry, withdrawal and invalidation remain available for recovery.
        if (consumption || (!previous.result && next.result?.reason === 'answered'))
          throw new CoreError('E_RELATION', 'retired decision cannot be answered or consumed')
      }
      if (consumption && !previous?.consumption) {
        const associated = batch.some(
          (row) =>
            row.lane === e.lane &&
            (consumption.effectId === null
              ? row.type === 'x/core/loop-checkpoint' ||
                (row.type === 'x/core/decision-checkpoint' &&
                  row.origin === 'system' &&
                  row.trust === 'trusted' &&
                  (row.data as { handle?: { id?: string }; operationId?: string }).handle?.id ===
                    previous?.handle.id &&
                  (row.data as { operationId?: string }).operationId === previous?.request.operationId)
              : row.type === 'effect/intent' &&
                (row.data as { effectId?: string })?.effectId === consumption.effectId),
        )
        if (!associated)
          throw new CoreError(
            'E_RELATION',
            'Decision consumption requires the original intent or next checkpoint in the same batch',
          )
      }
    }
    if (e.type === 'tool/result') {
      const id = String(d?.toolUseId)
      const call = s.toolCalls.get(id)
      const step = s.openStep.get(lane)
      const sameStep = !!call && !!step && call.turn === step.turn && call.step === step.step
      // A synthetic closer names the call it is closing; the code alone, pointing at nothing, is not
      // an exemption.
      const closer = CLOSER_CODES.has(String(d?.code)) && !!e.sourceEventSeqs?.length
      // A resumed turn writes the parked call's result in a new step, so it must both be a resume
      // turn and point at the call it is finishing.
      const resume = turn?.trigger === 'approval-resume' && !!call && !!e.sourceEventSeqs?.includes(call.seq)
      if (!sameStep && !closer && !resume)
        throw new CoreError('E_RELATION', `tool/result ${id} without prior tool/call in this step`, {
          lane,
          seq,
        })
    }
    if (e.type === 'request/sent') {
      const sources = e.sourceEventSeqs ?? []
      const [headerSeq, intentSeq] = sources
      const pending = [...s.pendingEffects.values()].find(
        (effect) => effect.intentSeq === intentSeq && effect.kind === 'inference' && effect.lane === lane,
      )
      if (
        sources.length !== 2 ||
        headerSeq === undefined ||
        intentSeq === undefined ||
        !(headerSeq < intentSeq && intentSeq < seq) ||
        turn?.lastHeaderSeq !== headerSeq
      )
        throw new CoreError('E_RELATION', 'request/sent must source the current header then intent', {
          lane,
          seq,
        })
      if (!s.openStep.has(lane))
        throw new CoreError('E_RELATION', 'request/sent outside an open step', { lane, seq })
      if (!pending)
        throw new CoreError('E_RELATION', 'request/sent without pending inference intent', { lane, seq })
      if (pending.receiptSeq !== undefined)
        throw new CoreError('E_RELATION', 'duplicate request/sent for inference effect', { lane, seq })
      if (pending.firstOutputSeq !== undefined)
        throw new CoreError('E_RELATION', 'request/sent after model output', { lane, seq })
    }
    if (e.type === 'assistant/output') {
      const effectId = typeof d?.effectId === 'string' ? d.effectId : ''
      const pending = s.pendingEffects.get(effectId)
      if (pending?.kind !== 'inference' || pending.lane !== lane)
        throw new CoreError('E_RELATION', 'assistant/output without pending inference on its lane', {
          lane,
          seq,
        })
      // Checked against committed state, so a started row still queued behind an earlier commit is
      // not required here: the writer admits started, progress and interrupted in that order.
      if (
        d?.state === 'started' &&
        (pending.receiptSeq === undefined || pending.firstOutputSeq !== undefined)
      )
        throw new CoreError('E_RELATION', 'assistant/output started before the receipt or twice', {
          lane,
          seq,
        })
      if (d?.state !== 'started' && pending.interruptedSeq !== undefined)
        throw new CoreError('E_RELATION', 'assistant/output after the stream was recorded as cut', {
          lane,
          seq,
        })
    }
    if (e.type === 'turn/end' && s.openStep.has(lane))
      throw new CoreError('E_RELATION', 'turn/end with open step', { lane, seq })
    if (typeof e.surfaceOp === 'object' && e.surfaceOp.op === 'replace') {
      const cache = surfaces?.get(lane)
      // Without a cache there is no surface to judge the range against, and a replace that is not
      // judged is one that can drop rows the model still needs, so it is refused rather than waved
      // through. The range is judged against the committed surface only: rows earlier in this batch
      // have no seq yet, so none of them can be named as a boundary.
      if (!cache)
        throw new CoreError('E_SURFACE_RANGE', `no surface cache for lane ${lane} to validate a replace`, {
          lane,
          seq,
        })
      validateReplace(e.surfaceOp, e.sourceEventSeqs ?? [], cache.nodes(), cache.eventsById())
    }
    s = reduce(s, { ...e, seq } as Event)
  }
  // Checked once at the end rather than per row, because a batch legitimately opens a turn in one
  // row and the cell is written with the batch. A lane with one and not the other cannot be resumed:
  // either a turn is running with no program counter, or a counter survives the turn it belonged to.
  if (!opLanes) return
  for (const lane of new Set([...s.openTurn.keys(), ...opLanes])) {
    const hasTurn = s.openTurn.has(lane)
    const hasOp = opLanes.has(lane)
    if (hasTurn !== hasOp)
      throw new CoreError(
        'E_RELATION',
        `lane ${lane}: open turn (${hasTurn}) must match op.state presence (${hasOp})`,
        { lane },
      )
  }
}

/** The lanes holding a program-counter cell once `op` is committed on top of `log`'s cells. */
export function opLanesAfter(log: SessionLogImpl, op: OpWrite | undefined): Set<string> {
  const lanes = log.opLanes()
  if (op?.data === null) lanes.delete(op.lane)
  else if (op) lanes.add(op.lane)
  return lanes
}

export function makeRelationCheck(
  tracker: StateTracker,
  surfaces?: Map<string, SurfaceCache>,
): (
  events: readonly CheckedEvent[],
  log?: SessionLogImpl,
  op?: OpWrite,
  backgroundAuthority?: object,
) => void {
  return (events, log, op, authority) =>
    checkRelations(
      events,
      tracker.state,
      surfaces,
      log ? opLanesAfter(log, op) : undefined,
      log ? backgroundAppendAllowed(authority, log, events) : true,
    )
}
