import { type OpStateObj, withPhase } from '@agnes/core-common/step/op-state'
import type { EventInput, Seq } from '@agnes/core-common/types'
import type { LoopRequestOptions } from '@agnes/extension-api'
import { guardRecapMessage } from '../../child/recap-validator.js'
import { loopEventContext } from '../../loop/events.js'
import { finishAborted } from '../../step/control.js'
import type { SessionImpl, StepOutcome } from '../../step/session.js'
import { turnMaxSteps } from '../../step/step-cap.js'
import {
  beginSoftClosing,
  executionLimit,
  isDeadlineExceeded,
  requestTimeout,
  timeoutError,
  turnTimeLimit,
} from '../../step/time-limit.js'
import type { ModelExecution } from '../model-execution.js'
import type { PreparedInferenceRequest, prepareInferenceRequest } from './inference.js'

/**
 * A soft time limit's closing request: once the deadline has passed, the model gets one tool-free
 * request for its final answer. A hard time limit and a step ceiling get none; they end the turn
 * with the kernel's own `aborted` (timeout) and `max_steps` reasons, and Core writes no reply.
 */
type Closing = 'deadline'
const options: LoopRequestOptions = {
  tools: [],
  tailNote: {
    text: "This turn's time limit is reached. End with a brief text summary of completed work, checks and outstanding work. No more tools are available.",
  },
}

export function closingRequest(s: SessionImpl): Closing | undefined {
  if (turnMaxSteps(s) === 0) return
  const limit = turnTimeLimit(s.turn)
  if (!isDeadlineExceeded(limit, s.d.clock()) || limit?.hardTimeLimit) return
  beginSoftClosing(s)
  return 'deadline'
}

export async function prepareClosingRequest(
  s: SessionImpl,
  closing: Closing | undefined,
  prepare: typeof prepareInferenceRequest,
): Promise<PreparedInferenceRequest | StepOutcome> {
  if (!closing) return prepare(s)
  const op = s.op()!
  const type = 'x/core/closing-request'
  const prior = await s.d.log.scan({ type, lane: s.lane, fromSeq: op.meta.triggerSeq, limit: 1 })
  if (prior.length) {
    await requestTimeout(s)
    return finishAborted(s)
  }
  const result = await prepare(s, options)
  if (!('phase' in result))
    result.notes.push(s.ev(type, { reason: closing, turn: op.meta.turn }, { ignorable: true }))
  return result
}

/** Commit the model's actual cost and the terminal step before releasing its effect receipt. */
export async function settleClosing(
  s: SessionImpl,
  closing: Closing | undefined,
  execution: ModelExecution,
  cur: OpStateObj,
  stepEnd: EventInput,
  text: string,
  toolCalls: number,
  failed: boolean,
): Promise<StepOutcome | undefined> {
  const limit = turnTimeLimit(s.turn)
  const expired = isDeadlineExceeded(limit, s.d.clock())
  if (!closing && !expired && !execution.deadlineExpired) return
  if (s.ac.signal.aborted && !execution.deadlineExpired) return
  const timedOut =
    execution.deadlineExpired ||
    (closing === 'deadline' && isDeadlineExceeded(executionLimit(s), s.d.clock())) ||
    (expired && closing !== 'deadline') ||
    (closing === 'deadline' && (failed || toolCalls > 0 || !text.trim()))
  if (timedOut) await requestTimeout(s)
  const reason = timedOut ? 'aborted' : 'completed'
  const rows: EventInput[] = []
  // Not timed out means the closing request returned the model's own tool-free answer.
  if (!timedOut) {
    const { content, event } = await guardRecapMessage(
      s,
      [{ type: 'text', text: text.trim() }],
      cur.meta.triggerSeq,
    )
    await s.loopEvents.dispatch(
      'after_model_response',
      { content, stopReason: 'end_turn' },
      loopEventContext(s, s.ac.signal),
    )
    if (event) rows.push(event)
    rows.push(
      s.ev(
        'assistant/message',
        { content, stopReason: 'end_turn', requestSeq: s.lastSeq },
        { origin: 'model' },
      ),
    )
  }
  const phase = { kind: 'checkpoint', continuation: 'may_finish', triggerSeq: cur.meta.triggerSeq } as const
  await execution.commit(
    [...rows, ...execution.rows(timedOut ? 'aborted' : failed ? 'error' : 'ok', timedOut || failed), stepEnd],
    (state, nextSeq) =>
      state &&
      withPhase(state, phase, rows.length ? { latestAssistantSeq: (nextSeq + rows.length - 1) as Seq } : {}),
  )
  if (s.op()?.control.status === 'cancel_requested') return finishAborted(s)
  await s.endTurn(reason, timedOut ? { error: timeoutError } : {})
  return { phase: 'terminal', reason: s.committedTurnReason ?? reason }
}
