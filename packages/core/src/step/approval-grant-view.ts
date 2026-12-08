import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import type { ToolPolicySelection } from '@agnes/extension-api'
import type { ResolvedToolCallPolicy } from '@agnes/protocol'
import { listSessionGrants, sessionPolicyBinding } from './approval-grants.js'
import { modelVisibleTool } from './model-tools.js'
import type { SessionImpl } from './session.js'
import { toolFilterRule } from './tool-filter.js'

const unavailable = new WeakSet<SessionImpl>()

/** A read-only view of reusable session decisions whose bindings still match this request. */
export async function approvalGrantView(s: SessionImpl, disclosed?: readonly string[]) {
  if (!s.sessionAllows.size || s.roleAuthority) return []
  const signal = s.ac.signal
  let settings: ToolPolicySelection | undefined
  let selected: ReturnType<SessionImpl['toolPolicy']>
  try {
    settings = await s.d.toolPolicySettings?.(s.preset.approval.policy ?? 'default', signal)
    signal.throwIfAborted()
    selected = s.toolPolicy(settings?.policy)
    unavailable.delete(s)
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof Error && error.name === 'AbortError') throw error
    if (!unavailable.has(s)) {
      unavailable.add(s)
      s.d.logger.warn('session permission view unavailable', { reason: 'policy-unavailable' })
    }
    return []
  }
  const available = disclosed ?? (s.turn ? s.operationContext().disclosed : undefined)
  const imageInput = s.computerUseAllowed()

  const view = new Map<string, { toolId: string; scope: string; fingerprint: string }>()
  for (const grant of listSessionGrants(s)) {
    const decision = s.state.registers.decisionStates.get(grant.grantId)?.value
    const subject = decision?.request.spec.subject as
      | {
          policyBinding?: string
          call?: { definitionFingerprint?: string; resolvedPolicy?: ResolvedToolCallPolicy }
        }
      | undefined
    const tool = s.currentTools().resolve(grant.toolId)
    if (
      !tool ||
      (available && !available.includes(grant.toolId)) ||
      !modelVisibleTool(tool, imageInput) ||
      toolFilterRule(s.toolFilter, grant.toolId) ||
      !subject?.call?.resolvedPolicy ||
      subject.call.definitionFingerprint !== tool.definitionFingerprint
    )
      continue
    const policy = sessionPolicyBinding(subject.call.resolvedPolicy, settings, selected)
    if (policy !== subject.policyBinding) continue
    const fingerprint = sha256Hex(
      canonicalJson([
        1,
        s.d.actor.org,
        s.d.actor.id,
        s.key,
        s.lane,
        policy,
        tool.definitionFingerprint,
        grant.toolId,
        grant.scope,
      ]),
    )
    view.set(fingerprint, { toolId: grant.toolId, scope: grant.scope, fingerprint })
  }
  return [...view.values()].sort((a, b) => a.fingerprint.localeCompare(b.fingerprint))
}
