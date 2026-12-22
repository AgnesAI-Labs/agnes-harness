import type { Actor } from '../gen/ts/session-v1.js'

const parentAgent = 'parent'
const delegatedModelMessages = new WeakSet<object>()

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

/** Core-owned, in-process provenance. Request text and serialized copies cannot carry this mark. */
export function markDelegatedModelMessage(message: object): void {
  delegatedModelMessages.add(message)
}

export function isDelegatedModelMessage(message: object): boolean {
  return delegatedModelMessages.has(message)
}

/** Carry provenance across an exact copy of a message list. */
export function inheritDelegatedModelMessages(source: readonly object[], target: readonly object[]): void {
  source.forEach((message, index) => {
    const copy = target[index]
    if (copy && delegatedModelMessages.has(message)) delegatedModelMessages.add(copy)
  })
}

// Like message provenance, this is never serialized. A copy or replacement loses the grant.
const highResolutionToolImages = new WeakSet<object>()

export function markHighResolutionToolImage(block: object) {
  highResolutionToolImages.add(Object.freeze(block))
}

export function isHighResolutionToolImage(block: object | undefined) {
  return !!block && highResolutionToolImages.has(block)
}
