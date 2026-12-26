import { PREFIX_OPTION } from '@agnes/core-common/command-table/prefix'
import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import { CoreError, type Event, type Seq } from '@agnes/core-common/types'
import { outwardApprover } from '@agnes/core-effects/effects/approval-answer'
import type { DecisionSnapshot } from '@agnes/extension-api'
import { inspectJsonData, type ToolCall, type TurnStart } from '@agnes/protocol'
import { hasTrustedToolCallProvenance, toolPolicyBindingProblem } from '../../registry/tool-policy.js'
import { coreToolPermission } from '../../step/decision-authority.js'
import type { SessionImpl } from '../../step/session.js'

const retiredOptions = ['allowed-once', 'allowed-session', 'allowed-permanent', PREFIX_OPTION, 'rejected']

const trustedSystem = (row?: Event): row is Event => row?.origin === 'system' && row.trust === 'trusted'

type Binding = { turn?: number; step?: number; call?: ToolCall & { argsSeq?: Seq } }

/** A retired start used the first human answer as its third source, even if the answer was later consumed. */
export async function assertRetiredApprovalContinuation(
  s: SessionImpl,
  start: Event,
  originalTurn: Event,
  { requestId, toolUseId, turn, step }: NonNullable<TurnStart['continues']>,
  callSeq: Seq,
  answerSeq: Seq,
): Promise<void> {
  if (
    !trustedSystem(start) ||
    !trustedSystem(originalTurn) ||
    originalTurn.seq <= (s.d.log.parent?.boundarySeq ?? 0) ||
    answerSeq <= callSeq ||
    answerSeq >= start.seq
  )
    return
  const lane = s.lane
  const [answer] = await s.d.log.scan({ type: 'decision/state', lane, fromSeq: answerSeq, toSeq: answerSeq })
  if (!trustedSystem(answer) || answer.register !== 'decision/state') return
  const value = answer.data as DecisionSnapshot | null
  if (!value) return
  const { handle, request, answerCommand, result } = value
  if (
    handle.id !== requestId ||
    handle.sessionId !== s.key ||
    handle.profileId != null ||
    request.lane !== lane ||
    request.operationId !== toolUseId ||
    !coreToolPermission(request.category === 'permission', request, request.spec) ||
    answerCommand?.seq !== answer.seq ||
    answerCommand.revision !== value.revision ||
    value.consumption ||
    value.invalidation ||
    result?.reason !== 'answered' ||
    result.code === 'full-access' ||
    result.authorization ||
    !outwardApprover(result.answeredBy) ||
    !retiredOptions.includes(result.response.option) ||
    !request.spec.options.includes(result.response.option)
  )
    return

  const binding = request.spec.subject as Binding | null
  const [call] = await s.d.log.scan({ type: 'tool/call', lane, fromSeq: callSeq, toSeq: callSeq })
  const original = call?.data as ToolCall | undefined
  if (
    !hasTrustedToolCallProvenance(call) ||
    !original ||
    original.toolUseId !== toolUseId ||
    binding?.turn !== turn ||
    binding.step !== step ||
    binding.call?.argsSeq !== callSeq ||
    binding.call.toolUseId !== toolUseId ||
    binding.call.name !== original.name ||
    binding.call.ordinal !== original.ordinal ||
    toolPolicyBindingProblem(binding.call, original)
  )
    return
  const args = inspectJsonData(original.args, 96000).ok
    ? original.args
    : { contentRef: { sessionId: s.key, seq: callSeq, hash: sha256Hex(canonicalJson(original.args)) } }
  if (canonicalJson(binding.call.args) !== canonicalJson(args)) return
  const [end] = await s.d.log.scan({
    type: 'turn/end',
    lane,
    fromSeq: callSeq + 1,
    toSeq: start.seq - 1,
    limit: 1,
  })
  if (
    !trustedSystem(end) ||
    !end.sourceEventSeqs?.includes(originalTurn.seq) ||
    (end.data as { reason?: string }).reason !== 'parked'
  )
    return

  await s.d.log.fullVerified()
  throw new CoreError('E_UNSUPPORTED', 'An unfinished turn contains a retired approval continuation.', {
    reason: 'retired-approval-continuation',
  })
}
