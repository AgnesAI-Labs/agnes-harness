import { outwardApprover } from '@agnes/core-effects/effects/approval-answer'
import { type DecisionSpec, isOutwardCheckpoint } from '@agnes/extension-api'
import { automaticPermissionDecision, isPermissionPurpose, validateActor } from '@agnes/protocol'
import type { DecisionAnswerContext, DecisionAuthority, DecisionSource } from './decisions.js'

/** Core's own tool gate: the only request a declaring role answers automatically under full access. */
export function coreToolPermission(
  permission: boolean,
  origin: { readonly owner: string; readonly sourcePackage: string },
  spec: DecisionSpec,
): boolean {
  return (
    permission &&
    origin.owner === 'core/tool-permission' &&
    origin.sourcePackage === '@agnes/core' &&
    spec.purpose === 'tool.permission'
  )
}

/** An outward checkpoint: only a person answers it, and only by approving or rejecting this one call. */
const outward = (spec: DecisionSpec) =>
  isOutwardCheckpoint((spec.subject as { approval?: unknown } | null)?.approval)

/** The automatic full-access answer, if any: open to a main session, and to a declaring role for core tool gates only. */
export function automaticAnswer(
  s: DecisionAuthority,
  spec: DecisionSpec,
  permission: boolean,
  origin: { readonly owner: string; readonly sourcePackage: string },
) {
  if (outward(spec)) return undefined
  if (s.refuseApprovals && !(s.delegatedFullAccess === true && coreToolPermission(permission, origin, spec)))
    return undefined
  return automaticPermissionDecision(
    s.permissionContext,
    spec.purpose,
    spec.options,
    permission ? 'permission' : 'question',
  )
}

/** A role may ask a person through Core's tool gate; plugin permission and signature gates stay refused. */
export function delegatedDecisionRefused(
  s: DecisionAuthority,
  source: DecisionSource,
  spec: DecisionSpec,
): boolean {
  return Boolean(
    s.refuseApprovals &&
      (source.permission || isPermissionPurpose(spec.purpose) || spec.purpose === 'business.confirm') &&
      !(s.delegatedToolApprovals !== false && coreToolPermission(source.permission === true, source, spec)),
  )
}

/**
 * Refusal at request time covers explicit unattended refusal for permission gates, role restrictions,
 * and unanswered business confirmations in unattended turns with parking disabled. An independent
 * business confirmation has no later approval delivery.
 */
export function requestRefusal(
  s: DecisionAuthority,
  source: DecisionSource,
  spec: DecisionSpec,
): 'delegated-approval-refused' | 'unattended-refused' | undefined {
  if (source.permission === true && s.unattendedRefuse?.() === true) return 'unattended-refused'
  if (delegatedDecisionRefused(s, source, spec)) return 'delegated-approval-refused'
  if (spec.purpose === 'business.confirm' && s.refuseUnanswered === true) return 'unattended-refused'
  return undefined
}

export function humanDecisionActorAllowed(
  s: DecisionAuthority,
  context: DecisionAnswerContext,
  spec: DecisionSpec,
): boolean {
  return (
    validateActor(context.actor).ok &&
    context.category === 'human' &&
    context.actor.role !== 'agent' &&
    !(s.refuseApprovals && context.actor.role === 'system') &&
    (!(
      outward(spec) ||
      (spec.purpose === 'business.confirm' && s.permissionContext?.policy === 'full-access')
    ) ||
      outwardApprover(context.actor))
  )
}
