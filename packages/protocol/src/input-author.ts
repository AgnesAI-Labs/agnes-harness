import type { Actor } from '../gen/ts/session-v1.js'

const parentAgent = 'parent'

/** Set by child dispatch after authenticating the controlling parent. Preserve the subject and restrictions. */
export function parentAgentInput(actor: Actor): Actor {
  return { ...actor, attrs: { ...actor.attrs, inputDelegation: parentAgent } }
}

export function isParentAgentInput(attrs: unknown): boolean {
  return (
    !!attrs &&
    typeof attrs === 'object' &&
    'inputDelegation' in attrs &&
    attrs.inputDelegation === parentAgent
  )
}
