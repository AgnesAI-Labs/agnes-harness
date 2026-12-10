import { type FrozenPlan, ticketId } from '@agnes/core-common/context-pipeline'
import { CoreError } from '@agnes/core-common/types'
import { scanAll } from '@agnes/core-ledger/log/scan-pages'
import { namespacedInvocationId } from '../../loop/scoped-side-call.js'
import {
  createSideCallEffectPort,
  type SideCallEffectBinding,
} from '../../orchestrator/side-call-effect-port.js'
import type { SessionImpl } from '../../step/session.js'
import { matchesPhysical, type PhysicalAdmission } from './compaction-admission.js'

// #05 reconciles raw usage after disposition. Its executor persists the accepted physical
// terminal and actual text before returning, so obtain that terminal through the owning reader.
export async function confirmedSideCall(
  s: SessionImpl,
  plan: FrozenPlan,
  texts: readonly string[],
  ids: readonly string[],
  admission: PhysicalAdmission,
) {
  if (texts.length !== 1 || ids.length !== 1) throw new CoreError('E_ENVELOPE', 'terminal-rejected')
  const invocation = namespacedInvocationId('core:compaction', ticketId(plan.ticket) + ':0')
  const receipt = await createSideCallEffectPort(s).status(invocation)
  if (receipt.status !== 'finished' || receipt.result.status !== 'ok' || receipt.result.text !== texts[0])
    throw new CoreError('E_ENVELOPE', 'terminal-rejected')
  const rows = await scanAll((q) => s.scan(q), {
    type: ['x/core/compaction-attempt', 'x/core/side-call-intent', 'x/core/compaction-usage'],
    lane: s.lane,
    fromSeq: plan.ticket.baseUpto + 1,
    toSeq: s.lastSeq,
  })
  const intents = rows.filter(
    (e) =>
      e.type === 'x/core/side-call-intent' &&
      e.origin === 'system' &&
      e.trust === 'trusted' &&
      (e.data as { binding: SideCallEffectBinding }).binding.effectId === 'side:' + invocation,
  )
  const binding = (intents[0]?.data as { binding: SideCallEffectBinding } | undefined)?.binding
  if (
    intents.length !== 1 ||
    !binding ||
    binding.auditBindingHash !== receipt.requestHash ||
    !matchesPhysical(admission, plan, binding.requestDerivedHash, ids[0]!) ||
    binding.compaction?.logicalId !== plan.ticket.logicalId ||
    binding.compaction.segment !== 0
  )
    throw new CoreError('E_ENVELOPE', 'terminal belongs to a different physical request')
  const bound = rows.filter(
    (e) =>
      e.type === 'x/core/compaction-attempt' &&
      e.origin === 'system' &&
      e.trust === 'trusted' &&
      (e.data as { effectId: string }).effectId === 'side:' + invocation,
  )
  const d = bound[0]?.data as { attemptId: string; logicalId: string; segment: number } | undefined
  if (
    bound.length !== 1 ||
    d?.logicalId !== plan.ticket.logicalId ||
    d.segment !== 0 ||
    d.attemptId !== ids[0]
  )
    throw new CoreError('E_ENVELOPE', 'unbound physical attempt')
  const raw = rows.filter(
    (e) =>
      e.type === 'x/core/compaction-usage' &&
      e.origin === 'system' &&
      e.trust === 'trusted' &&
      e.seq > bound[0]!.seq &&
      (e.data as { effectId: string }).effectId === binding.effectId &&
      (e.data as { attemptId: string }).attemptId === ids[0],
  )
  const output = raw.length === 1 ? (raw[0]!.data as { output: number | null }).output : null
  return {
    text: receipt.result.text,
    verifiedOutput:
      typeof output === 'number' && Number.isSafeInteger(output) && output >= 0 ? output : undefined,
  }
}
