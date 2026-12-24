import { type OpStateObj, withPhase } from '@agnes/core-common/step/op-state'
import type { EventInput, Seq } from '@agnes/core-common/types'
import type { LoopRequestOptions } from '@agnes/extension-api'
import { guardRecapMessage } from '../../child/recap-validator.js'
import { loopEventContext } from '../../loop/events.js'
import { finishAborted } from '../../step/control.js'
import type { SessionImpl, StepOutcome } from '../../step/session.js'
import { turnMaxSteps, wrapUpEnabled } from '../../step/step-cap.js'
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

type Closing = 'max_steps' | 'deadline'
const text =
  'End with a brief text summary of completed work, checks and outstanding work. No more tools are available.'
const options: LoopRequestOptions = { tools: [], tailNote: { text } }

export function closingRequest(s: SessionImpl): Closing | undefined {
  const max = turnMaxSteps(s)
  if (max === 0) return
  const limit = turnTimeLimit(s.turn)
  if (isDeadlineExceeded(limit, s.d.clock())) {
    if (limit?.hardTimeLimit) return
    beginSoftClosing(s)
    return 'deadline'
  }
  const op = s.op()
  if (!op || op.step !== max || s.state.openStep.has(s.lane) || !wrapUpEnabled(s)) return
  for (const node of s.surface()) {
    if (node.seq < op.meta.triggerSeq || node.kind !== 'assistant') continue
    const reply = node.event.data as { stopReason?: string; content?: { type: string; text?: string }[] }
    if (
      reply.stopReason === 'end_turn' &&
      reply.content?.some((block) => block.type === 'text' && block.text?.trim())
    )
      return
  }
  return 'max_steps'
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
    if (closing === 'deadline') {
      await requestTimeout(s)
      return finishAborted(s)
    }
    await s.endTurn('max_steps')
    return { phase: 'terminal', reason: s.committedTurnReason ?? 'max_steps' }
  }
  const result = await prepare(s, options)
  // The text goes out with this request only: as history it would tell a later turn that it has no
  // tools. The row that marks the closing request says what the model was told.
  if (!('phase' in result))
    result.notes.push(s.ev(type, { reason: closing, turn: op.meta.turn, text }, { ignorable: true }))
  return result
}

// A tool-only reply carries no usable summary. Report only work the ledger actually records.
function stepLimitSummary(s: SessionImpl, trigger: Seq): string {
  const results = s.surface().filter((node) => node.seq >= trigger && node.kind === 'tool_result')
  const errors = results.filter((node) => (node.event.data as { isError?: boolean }).isError).length
  return `Step limit reached. The turn recorded ${results.length} tool results, including ${errors} errors. The model returned no final text.`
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
  const reason = timedOut ? 'aborted' : closing === 'max_steps' ? 'max_steps' : 'completed'
  const rows: EventInput[] = []
  if (!timedOut) {
    const modelAnswer = !failed && toolCalls === 0 && !!text.trim()
    const summary = modelAnswer ? text.trim() : stepLimitSummary(s, cur.meta.triggerSeq)
    const { content, event } = await guardRecapMessage(
      s,
      [{ type: 'text', text: summary }],
      cur.meta.triggerSeq,
    )
    if (modelAnswer)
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
        { origin: modelAnswer ? 'model' : 'system' },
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
