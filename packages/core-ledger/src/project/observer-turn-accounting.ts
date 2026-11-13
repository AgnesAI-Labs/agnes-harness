import type { CostLedger, ObserverCallView, Timing } from '@agnes/protocol'
import { projectionGet as get, type ProjectionWork, projectionSet as set } from './projection-state.js'
import { publicTextTiming } from './public-text-timing.js'
import {
  applyUsageAccounting,
  type UsageAccountingState,
  usageAccountingCost,
  usageAccountingView,
} from './usage-accounting.js'
export type ObserverProjectionCall = {
  seq: number
  effectId: string
  model: string
  order: number
  orderKnown: boolean
  ordinal: number | null
  timing?: Timing
  accounting: UsageAccountingState
}
/** Only the needed original/effect is loaded; the shared accounting reducer owns every numeric rule. */
export function* accountUsage(
  state: UsageAccountingState,
  prefix: string,
  seq: number,
  lane: string,
  row: CostLedger,
): ProjectionWork<boolean> {
  const duplicate = yield* get<true>(`${prefix}/effects/${row.effectId}`)
  const original = row.adjustment
    ? yield* get<UsageAccountingState['originals'][string]>(`${prefix}/originals/${row.adjustment.of}`)
    : undefined
  const scratch: UsageAccountingState = {
    ...state,
    effects: duplicate ? { [row.effectId]: true as const } : {},
    originals: original && row.adjustment ? { [row.adjustment.of]: original } : {},
  }
  if (!applyUsageAccounting(scratch, seq, lane, row)) return false
  yield* set(`${prefix}/effects/${row.effectId}`, true)
  if (!row.adjustment) yield* set(`${prefix}/originals/${seq}`, scratch.originals[String(seq)])
  Object.assign(state, scratch, { effects: {}, originals: {} })
  return true
}
export function observerProjectionCallView(call: ObserverProjectionCall): ObserverCallView {
  return {
    effectId: call.effectId,
    seq: call.seq,
    ordinal: call.ordinal,
    model: call.model,
    tokens: usageAccountingView(call.accounting).observedTokens,
    cost: usageAccountingCost(call.accounting),
    timing: publicTextTiming([
      {
        order: call.orderKnown ? call.order : 0,
        ordinal: call.orderKnown ? call.ordinal : null,
        ...(call.orderKnown && call.timing ? { timing: call.timing } : {}),
      },
    ]),
  }
}
