import { CoreError } from '@agnes/core-common/types'
import type { ApprovalGrantQuery } from '@agnes/core-effects/effects/seams'
import type { ToolMeta, ToolPolicyDecision, ToolPolicyInput } from '@agnes/extension-api'
import { automaticPermissionDecision, type JsonValue, type ResolvedToolCallPolicy } from '@agnes/protocol'
import type { RegisteredTool } from '../../registry/tools.js'
import {
  type ApprovalGrantBinding,
  approvalBindingHash,
  sessionGrantKey,
} from '../../step/approval-grants.js'
import type { SessionImpl } from '../../step/session.js'
import type { PlannedCall } from './tools.js'

/** Build from live session inputs at each review, including the pre-commit human review. */
export function toolPolicyInput(
  s: SessionImpl,
  call: PlannedCall,
  def: RegisteredTool,
  input: {
    meta: ToolMeta
    policy: ResolvedToolCallPolicy
    approvalMode: ToolPolicyInput['approvalMode']
    taint?: boolean
  },
): ToolPolicyInput {
  const { meta, policy, approvalMode, taint } = input
  return {
    sessionKey: s.key,
    workspaceRoot: s.workspaceRoot,
    cwd: s.d.cwd,
    actor: s.d.actor,
    call: {
      id: call.toolUseId,
      name: call.name,
      args: call.args as JsonValue,
      description: def.description,
      parameters: def.parameters as JsonValue,
      definitionFingerprint: call.definitionFingerprint,
    },
    policy,
    category: meta.isOpenWorld ? 'external' : policy.isReadOnly ? 'read' : 'write',
    tainted: taint ?? s.laneTaint(),
    fullAccess: s.yolo || automaticPermissionDecision(s.permissionContext) !== undefined,
    approvalMode,
  }
}

export function assertToolPolicyDecision(permission: ToolPolicyDecision): void {
  if (
    !permission ||
    !['allow', 'ask', 'deny'].includes(permission.effect) ||
    typeof permission.reason !== 'string'
  )
    throw new CoreError('E_ENVELOPE', 'invalid ToolPolicy decision')
}

export function requiresHumanApproval(permission: ToolPolicyDecision): boolean {
  if (permission.approval === undefined) return false
  if (
    permission.effect !== 'ask' ||
    permission.approval?.reviewerRequirement !== 'human' ||
    permission.approval?.grantConstraints !== 'once' ||
    !/^[a-f0-9]{64}$/.test(permission.approval.subjectRevision)
  )
    throw new CoreError('E_ENVELOPE', 'invalid human approval constraints')
  return true
}

export function requiresApprovalInAutomaticMode(policy: ResolvedToolCallPolicy, taint: boolean): boolean {
  return (
    policy.requiresApproval === 'always' ||
    (policy.requiresApproval === 'destructive' && policy.isDestructive) ||
    (taint && !policy.isReadOnly && !policy.isPresentational)
  )
}

export function matchesReviewedPermission(
  current: ToolPolicyDecision,
  earlier: ToolPolicyDecision,
  humanOnly: boolean,
): boolean {
  return (
    !!current &&
    current.effect !== 'deny' &&
    (humanOnly
      ? current.effect === 'ask' && current.approval?.subjectRevision === earlier.approval?.subjectRevision
      : !current.approval)
  )
}

export function toolApprovalScope(
  s: SessionImpl,
  call: PlannedCall,
  input: {
    scope: string
    stepId: string
    policy: ResolvedToolCallPolicy
    policyBinding: string
    permission: ToolPolicyDecision
  },
) {
  const { scope, stepId, policy, policyBinding, permission } = input
  const bindingHash = approvalBindingHash({
    sessionKey: s.key,
    stepId,
    toolUseId: call.toolUseId,
    args: call.args,
    policyHash: call.policyHash,
    scope,
    ...(permission.approval ? { subjectRevision: permission.approval.subjectRevision } : {}),
  })
  const grantKey = sessionGrantKey({
    actor: s.d.actor,
    sessionKey: s.key,
    toolId: call.name,
    scope,
    definitionFingerprint: call.definitionFingerprint,
    policyBinding,
  })
  const durableBinding = durableGrantBinding(s, call, scope, policy, policyBinding)
  return { bindingHash, grantKey, durableBinding }
}

function durableGrantBinding(
  s: SessionImpl,
  call: PlannedCall,
  scope: string,
  policy: ResolvedToolCallPolicy,
  policyBinding: string,
): ApprovalGrantBinding | undefined {
  const policyDigest = s.d.policyDigest ?? null
  if (policyDigest === null || !/^sha256-[a-f0-9]{64}$/.test(policyDigest)) return undefined
  return {
    actor: s.d.actor,
    policyDigest,
    toolId: call.name,
    scope,
    policyVersion: policy.policyVersion,
    definitionFingerprint: call.definitionFingerprint,
    policyBinding,
  }
}

export function durableGrantIdentity(
  binding: ApprovalGrantBinding,
): Pick<ApprovalGrantQuery, 'policyDigest' | 'actorId' | 'actorOrg'> {
  return {
    policyDigest: binding.policyDigest,
    actorId: binding.actor.id,
    actorOrg: binding.actor.org,
  }
}

export function persistedApprovalBinding(
  call: PlannedCall,
  scope: string,
  policyVersion: string,
  policyBinding: string,
  approval?: ToolPolicyDecision['approval'],
): Parameters<typeof import('../../step/approval-grants.js').persistedToolApproval>[1] {
  return {
    toolUseId: call.toolUseId,
    args: call.args,
    scope,
    policyHash: call.policyHash,
    policyVersion,
    policyBinding,
    ...(approval ? { approval } : {}),
  }
}

export function toolApprovalOptions(onceOnly: boolean, durable: ApprovalGrantBinding | undefined) {
  return [
    'allowed-once' as const,
    ...(!onceOnly ? (['allowed-session'] as const) : []),
    ...(!onceOnly && durable ? (['allowed-permanent'] as const) : []),
    'rejected' as const,
  ]
}
