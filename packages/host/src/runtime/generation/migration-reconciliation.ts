export type Intent = { kind?: string; toolUseId?: string }
export type Result = { code?: string; partial: boolean; seq: number }
export type Settlement = { effectId: string; outcome: string; seq: number }

/** Add unresolved cancellations and effect outcomes without changing the supplied facts. */
export function classifyUnknown(
  initial: ReadonlyMap<string, number>,
  intents: ReadonlyMap<string, Intent>,
  results: ReadonlyMap<string, Result>,
  settlements: readonly Settlement[],
  safeCancelled: ReadonlySet<string>,
): Map<string, number> {
  const unknown = new Map(initial)
  const receiptFor = (effectId: string) => {
    const toolUseId = intents.get(effectId)?.toolUseId
    return toolUseId ? results.get(toolUseId) : undefined
  }
  const toolEffect = (effectId: string) => {
    const intent = intents.get(effectId)
    return intent?.kind === 'tool' || typeof intent?.toolUseId === 'string'
  }
  for (const event of settlements) {
    const receipt = receiptFor(event.effectId)
    const sentCancel = receipt?.code === 'CANCELLED' && receipt?.partial === true
    // A CANCELLED receipt without partial is the not-sent proof. Anything weaker may have run.
    const neverSent = receipt?.code === 'CANCELLED' && receipt?.partial !== true
    if (event.outcome === 'unknown') unknown.set(event.effectId, event.seq)
    else if ((event.outcome === 'ok' || event.outcome === 'error') && !sentCancel)
      unknown.delete(event.effectId)
    else if (
      event.outcome === 'aborted' &&
      toolEffect(event.effectId) &&
      !neverSent &&
      !safeCancelled.has(event.effectId)
    )
      unknown.set(event.effectId, event.seq)
  }
  for (const [toolUseId, receipt] of results)
    if (
      receipt.code === 'CANCELLED' &&
      receipt.partial &&
      ![...safeCancelled].some((id) => intents.get(id)?.toolUseId === toolUseId)
    )
      unknown.set(`tool:${toolUseId}`, receipt.seq)
  return unknown
}
