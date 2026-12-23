import { canonicalJson } from '@agnes/core-common/request/hash'
import { CoreError, type Seq } from '@agnes/core-common/types'
import { outwardApprover } from '@agnes/core-effects/effects/approval-answer'
import type { DecisionSnapshot, DecisionSpec } from '@agnes/extension-api'
import {
  type Actor,
  type DecisionCommandReceipt,
  inspectJsonData,
  validateActor,
  validateAgainst,
} from '@agnes/protocol'
import { DecisionCommandReceipt as ReceiptSchema } from '@agnes/protocol/gen/session-v1'
import { coreToolPermission, delegatedDecisionRefused } from './decision-authority.js'
import type { DecisionAuthority, DecisionSource } from './decisions.js'

export type AnsweredDecisionRef = {
  readonly id: string
  readonly sessionId: string
  readonly revision: number
}
type AnsweredDecision = DecisionSnapshot & {
  result: Extract<DecisionSnapshot['result'], { reason: 'answered' }>
}
export type ToolDecisionAnswer = AnsweredDecision & { answerCommand: DecisionCommandReceipt }

export function failDecision(message: string): never {
  throw new CoreError('E_RELATION', `DECISION_${message}`, {
    reason: message.toLowerCase().replaceAll('_', '-'),
  })
}

export function clarificationWindow(
  spec: DecisionSpec,
  source: Pick<DecisionSource, 'owner' | 'sourcePackage'>,
): number | undefined {
  if (
    source.owner !== 'agnes/interaction' ||
    source.sourcePackage !== '@agnes/base' ||
    spec.purpose !== 'interaction.clarify'
  )
    return undefined
  const subject = spec.subject
  const ms = subject && typeof subject === 'object' && !Array.isArray(subject) ? subject.timeoutMs : undefined
  return typeof ms === 'number' && Number.isInteger(ms) && ms > 0 && ms <= 60000 ? ms : 60000
}

export function decisionDeadline(value: DecisionSnapshot): number {
  const request = value.request
  const ttl = request.expiresAt === null ? Infinity : Date.parse(request.expiresAt)
  const window = clarificationWindow(request.spec, request)
  // Old clarification rows stored the generic approval TTL. Preserve their original question deadline.
  return window === undefined ? ttl : Math.min(ttl, Date.parse(request.createdAt) + window)
}

export function assertConsumableDecision(
  value: DecisionSnapshot,
  clock: () => number,
): asserts value is AnsweredDecision {
  if (
    value.consumption ||
    value.invalidation ||
    clock() >= decisionDeadline(value) ||
    value.result?.reason !== 'answered'
  )
    failDecision('NOT_CONSUMABLE')
}

export function recordedToolAnswer(
  { value, seq }: { value: AnsweredDecision; seq: Seq },
  ref: AnsweredDecisionRef,
  answerCommand: DecisionCommandReceipt,
  actor: Actor,
  source: DecisionSource,
  authority: DecisionAuthority,
): ToolDecisionAnswer {
  const { request, result, answerCommand: recorded } = value
  if (value.handle.id !== ref.id || value.revision !== ref.revision) failDecision('REVISION_CHANGED')
  if (
    !coreToolPermission(
      source.permission === true && request.category === 'permission',
      request,
      request.spec,
    )
  )
    failDecision('NOT_TOOL_PERMISSION')
  if (delegatedDecisionRefused(authority, source, request.spec)) failDecision('AUTHORITY_REVOKED')
  const subject = request.spec.subject
  const call = subject && typeof subject === 'object' && !Array.isArray(subject) ? subject.call : undefined
  if (
    request.operationId !== source.operationId ||
    !call ||
    typeof call !== 'object' ||
    Array.isArray(call) ||
    call.toolUseId !== request.operationId
  )
    failDecision('OPERATION_CHANGED')
  if (canonicalJson(request.requestedBy) !== canonicalJson(authority.actor)) failDecision('REQUESTER_CHANGED')
  if (result.code === 'full-access' || result.authorization || !outwardApprover(result.answeredBy))
    failDecision('HUMAN_REQUIRED')
  if (!validateActor(actor).ok || canonicalJson(result.answeredBy) !== canonicalJson(actor))
    failDecision('ANSWER_ACTOR_CHANGED')
  const receipt = inspectJsonData(answerCommand, 4096)
  if (
    !recorded ||
    recorded.revision !== value.revision ||
    recorded.seq !== seq ||
    !receipt.ok ||
    !validateAgainst(ReceiptSchema, receipt.value).ok ||
    canonicalJson(recorded) !== canonicalJson(receipt.value)
  )
    failDecision('ANSWER_COMMAND_CHANGED')
  // The response was already normalized when written. The receipt hashes the original command.
  return structuredClone({ ...value, answerCommand: recorded })
}
