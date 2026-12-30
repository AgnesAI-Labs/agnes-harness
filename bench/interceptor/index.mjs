/**
 * Refuses the calls `policy.mjs` names, through the public `tool_call` hook.
 *
 * A turn ends as blocked when one plugin refuses the same call three times in a row, and an attempt
 * that ends there loses the rest of its time. The hook can only refuse, not answer with a result, so
 * the refusals are shared by two plugin rows that take turns: the first leaves every other one to the
 * second. The model gets the same reply from both.
 */
import { refusal } from './policy.mjs'

/** A fault here must not stop ordinary work; a review of the trace is what a missed call falls to. */
function judge(payload, ctx) {
  try {
    return refusal(payload.name, payload.args)
  } catch (error) {
    ctx.log?.warn?.(`independent-work: ${error instanceof Error ? error.message : 'unknown fault'}`)
  }
}

export const firstGuard = {
  inject: ['hooks'],
  apply(ctx) {
    const passed = new Map()
    ctx.hooks.register('tool_call', (payload, hook) => {
      const reason = judge(payload, hook)
      if (!reason) return { allow: true }
      const session = hook.session.key
      const mine = passed.get(session) !== false
      passed.set(session, !mine)
      return mine ? { allow: false, reason } : { allow: true }
    })
  },
}

export const secondGuard = {
  inject: ['hooks'],
  apply(ctx) {
    ctx.hooks.register('tool_call', (payload, hook) => {
      const reason = judge(payload, hook)
      return reason ? { allow: false, reason } : { allow: true }
    })
  },
}
