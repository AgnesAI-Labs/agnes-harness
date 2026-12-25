import type { EventInput } from '@agnes/core-common/types'
import type { EffectHandle } from '@agnes/core-effects/effects/effect'
import type { ChainStep } from '../../step/session.js'
import { dispatchable } from '../../step/tool-recovery.js'
import { updateCall } from './tool-call-state.js'
import type { PlannedCall } from './tools.js'

/** Stage the first dispatch. Consumption runs inside the transition, against the live decision source. */
export function toolIntentChain(
  call: PlannedCall,
  started: EffectHandle,
  intentRows: EventInput[],
  approvalConsumptionRows: () => EventInput[],
): ChainStep[] {
  const chain: ChainStep[] = [
    {
      events: [],
      next: (cur) => updateCall(dispatchable(cur, call.toolUseId), call.toolUseId, { status: 'approved' }),
    },
    {
      events: intentRows,
      next: (cur) => {
        intentRows.push(...approvalConsumptionRows())
        return updateCall(cur, call.toolUseId, {
          status: 'dispatch_pending',
          effectId: started.effectId,
          dispatchAttempt: 1,
        })
      },
    },
  ]
  if (call.executionDomain === 'workspace')
    chain.push({
      events: [],
      next: (cur) =>
        updateCall(cur, call.toolUseId, {
          status: 'dispatched',
          effectId: started.effectId,
          dispatchAttempt: 1,
          dispatchPhase: 'may_have_sent',
        }),
    })
  return chain
}
