import { withPhase } from '@agnes/core-common/step/op-state'
import { CoreError } from '@agnes/core-common/types'
import type { LoopRequest } from '@agnes/extension-api'
import type { InferenceEvent, RequestBody } from '@agnes/protocol'
import { ModelExecution, startInferenceEffect } from '../execution/model-execution.js'
import { observePrefixAttempts, recordRequestComposition } from '../execution/request-composition.js'
import { actionBinding, preparedAction, publicationCheck } from '../execution/turn/action-evidence.js'
import { turnMcpBaselineEvent } from '../execution/turn/mcp-catalog.js'
import { requestTextRows } from '../execution/turn/request-texts.js'
import { type DeriveOutput, requestPendingMcpCatalog } from '../request/derive.js'
import { type ExperienceStamp, markExperienceCommitted } from '../request/experience.js'
import { experienceCommitCheck } from '../request/experience-dispatch.js'
import { committedRequestRows } from '../request/prefix-commit.js'
import { finishAborted } from '../step/control.js'
import type { SessionImpl } from '../step/session.js'
import { checkTurnAdmission, closeStoppedAdmission, TurnAdmissionStopped } from '../step/time-limit.js'
import { bindDelivery } from './delivery.js'
import { dispatchLoopEvent } from './events.js'
import type { LoopInvocations } from './invocations.js'

/** Commits one admitted request and streams its physical inference for a public loop. */
export async function* streamWire(
  s: SessionImpl,
  invocations: LoopInvocations,
  request: RequestBody,
  output: DeriveOutput,
  signal: AbortSignal,
  invocationId: string,
  preparedRequest: LoopRequest,
  preparedOutput: DeriveOutput,
  publication: { headerSeq?: number },
  checkRevision: () => void,
  stamp?: ExperienceStamp,
  inputTokens?: number,
): AsyncIterable<InferenceEvent> {
  const op = s.op()
  if (!op) throw new Error('Loop operation requires an accepted input')
  output.notes.push(...(await requestTextRows(s, output.request, output.media, 0)))
  await recordRequestComposition(s, output, request, op.step, actionBinding(preparedOutput))
  const effect = startInferenceEffect(s, request)
  const baseline = await turnMcpBaselineEvent(s, requestPendingMcpCatalog(output.request))
  const pre = [
    ...(baseline ? [baseline] : []),
    s.ev('x/core/loop-effect', { invocationId, effectId: effect.effectId }, { ignorable: true }),
    ...output.notes,
    s.ev('request/header', output.header),
    effect.intent,
  ]
  const memory = s.turn
  const freshness = experienceCommitCheck(s, stamp)
  const seqs = await s
    .transition(
      () => [invocations.claimEvent(invocationId, preparedRequest), ...committedRequestRows(s, output, pre)],
      (cur) => {
        return withPhase(checkTurnAdmission(s, op.meta.turn, cur), {
          kind: 'inference',
          gen: { status: 'effect_pending', attempt: 0, effectId: effect.effectId, slot: request.slot },
        })
      },
      {
        beforeCommit: async () => {
          await invocations.checkModelReplay(invocationId, preparedRequest)
          await freshness.beforeCommit?.()
        },
        commitCheck: () => {
          checkTurnAdmission(s, op.meta.turn)
          signal.throwIfAborted()
          checkRevision()
          freshness.commitCheck()
        },
      },
    )
    .catch(async (error: unknown) => {
      if (!(error instanceof TurnAdmissionStopped)) throw error
      await closeStoppedAdmission(s, op.meta.turn)
      const out = await finishAborted(s)
      throw new CoreError('E_BUDGET', 'Request admission stopped the turn', { reason: out.reason })
    })
  markExperienceCommitted(s, stamp)
  const headerSeq = seqs.at(-2)
  const intentSeq = seqs.at(-1)
  if (headerSeq === undefined || intentSeq === undefined)
    throw new CoreError('E_RELATION', 'inference dispatch lacks durable header/effect sources')
  // The note this request sent renders under this nonce on later turns; the epoch map must know it.
  publication.headerSeq = headerSeq
  s.recordEnvelopeHeader(headerSeq, output.header.envelopeNonce)
  if (memory) {
    memory.lastHeader = output.header
    memory.lastHeaderSeq = headerSeq
  }
  const action = preparedAction(preparedOutput)
  const attempts = observePrefixAttempts(s, output, op.step)
  const execution = new ModelExecution(s, {
    publicationCheck: publicationCheck(preparedOutput),
    ...(action ? { action } : {}),
    ...(attempts ? { transport: attempts.transport } : {}),
    wire: request,
    header: output.header,
    effect,
    headerSeq,
    intentSeq,
    signal,
    publicIterator: true,
    ...(inputTokens === undefined ? {} : { inputTokens }),
    turnId: op.meta.turn,
    step: op.step,
    memory,
  })
  let stopReason = 'end_turn'
  try {
    for await (const event of execution.stream()) {
      if (event.type === 'done') {
        stopReason =
          event.reason === 'length' ? 'max_tokens' : event.reason === 'toolUse' ? 'tool_use' : 'end_turn'
      }
      if (event.type === 'done' || event.type === 'error')
        await execution.commit(execution.rows(execution.outcome, execution.outcome !== 'ok'), (cur) => cur)
      yield event
    }
    if (execution.outcome === 'ok')
      await dispatchLoopEvent(
        s,
        'after_model_response',
        bindDelivery({ content: execution.content, stopReason }, publicationCheck(preparedOutput)),
        signal,
      )
  } finally {
    await execution.commit(execution.rows(execution.outcome, execution.outcome !== 'ok'), (cur) => cur)
    await attempts?.record()
  }
}
