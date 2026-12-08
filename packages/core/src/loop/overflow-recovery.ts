import { CoreError } from '@agnes/core-common/types'
import type { SessionImpl } from '../step/session.js'

/** A completed tool result starts a different primary input, even inside the same turn. */
export async function recoveryUnit(s: SessionImpl, trigger: number, cut = s.lastSeq) {
  const [tool] = await s.scan({
    lane: s.lane,
    type: 'tool/result',
    fromSeq: trigger,
    toSeq: cut,
    order: 'desc',
    limit: 1,
  })
  return tool?.seq ?? trigger
}
export function oneShotOverflow(s: SessionImpl) {
  const pin = s.d.log.contextIdentity?.metadata.contextPipeline.summary
  return pin === 'structured-sync' || pin === 'structured-async'
}

/** The pending inference intent itself spends the resend. It is durable before dispatch and
 * recovery sees it even when the process dies before the adapter reports a send. */
async function resendMarker(s: SessionImpl, trigger: number, intent: number) {
  if (!oneShotOverflow(s)) return
  const [marker] = await s.scan({
    type: 'x/core/compaction-takeover',
    lane: s.lane,
    fromSeq: trigger,
    toSeq: intent,
    order: 'desc',
    limit: 1,
  })
  const data = marker?.data as { reason?: string; trigger?: number; unit?: number } | undefined
  if (
    marker?.origin !== 'system' ||
    marker.trust !== 'trusted' ||
    marker.seq >= intent ||
    data?.reason !== 'provider-overflow' ||
    data.trigger !== trigger
  )
    return
  const unit = await recoveryUnit(s, trigger, intent)
  return marker.seq > unit && (data.unit ?? unit) === unit ? marker.seq : undefined
}

export async function spentOverflowResend(s: SessionImpl, trigger: number, intent: number) {
  return (await resendMarker(s, trigger, intent)) !== undefined
}

/** Some transports retry inside a single inference intent. Spend the physical right before
 * handing the adapter its final callback, even when it invokes admission twice concurrently. */
export function bindPrimaryResend(s: SessionImpl) {
  if (!oneShotOverflow(s)) return
  const op = s.op()
  if (op?.phase.kind !== 'inference' || op.phase.gen.status !== 'effect_pending') return
  const effectId = op.phase.gen.effectId
  const intent = s.state.pendingEffects.get(effectId)?.intentSeq
  if (!intent) throw new CoreError('E_RELATION', 'missing primary inference intent')
  return async (attemptId: string) => {
    const marker = await resendMarker(s, op.meta.triggerSeq, intent)
    if (marker === undefined) return
    const check = () => {
      if (
        s.closingOrClosed ||
        s.ac.signal.aborted ||
        s.state.pendingEffects.get(effectId)?.intentSeq !== intent
      )
        throw new CoreError('E_CAS', 'overflow resend is no longer pending')
    }
    await s.locked(async () => {
      const [spent] = await s.scan({
        type: 'x/core/overflow-resend',
        lane: s.lane,
        fromSeq: marker,
        toSeq: s.lastSeq,
        order: 'desc',
        limit: 1,
      })
      if (spent) throw new CoreError('E_BUDGET', 'overflow resend already dispatched')
      await s.d.log.append(
        [
          s.ev(
            'x/core/overflow-resend',
            { effectId, attemptId },
            { ignorable: true, sourceEventSeqs: [marker, intent] },
          ),
        ],
        { commitCheck: check },
      )
    })
    return check
  }
}
