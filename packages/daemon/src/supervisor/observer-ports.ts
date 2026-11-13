import type { ObserverWriterPort } from '@agnes/observability/observer'

type LocalRebuildPort = {
  rebuildLocal(id: string, input: { expectedPolicyRevision: number }, signal: AbortSignal): Promise<unknown>
}
const FIELDS: Record<keyof ObserverWriterPort | 'rebuildLocal', readonly string[]> = {
  rebuildLocal: ['expectedPolicyRevision'],
  installRules: ['rulesVersion'],
  setRulesBoundary: ['rulesDigest', 'expectedPolicyRevision'],
  bindLocalRebuild: ['rulesDigest'],
  enrollContinuation: ['expectedPolicyRevision', 'reason'],
  activate: ['channel', 'destinationId', 'expectedPolicyRevision'],
  revoke: ['channel', 'destinationId'],
  prepare: [],
  acknowledge: [],
}
/** A supervisor invocation gets only specific writer commands and an owner-fitted credential. */
export function observerPorts(deps: {
  /** Per-home sender owner closes its request gate synchronously before forwarding a policy change. */
  fenceRequests?(id: string): void
  /** Resource budget only; policy fencing precedes any wait here. */
  withSourceBudget?<T>(
    id: string,
    signal: AbortSignal,
    operation: (signal: AbortSignal) => Promise<T>,
  ): Promise<T>
  authorize(id: string, signal: AbortSignal): Promise<unknown>
  /** Normal backend admission is allowed for cold sessions; no model is dispatched. */
  session(
    id: string,
    signal: AbortSignal,
  ): Promise<{
    observerCommand(
      method: keyof ObserverWriterPort | 'rebuildLocal',
      input: unknown,
      credential: unknown,
      signal: AbortSignal,
    ): Promise<unknown>
  }>
}): ObserverWriterPort & LocalRebuildPort {
  const call = async (
    method: keyof ObserverWriterPort | 'rebuildLocal',
    id: string,
    input: unknown,
    signal: AbortSignal,
  ) => {
    signal.throwIfAborted()
    if (!input || typeof input !== 'object' || Array.isArray(input))
      throw new Error('observerAuthorityDenied')
    const fields = FIELDS[method]
    if (
      fields.length &&
      (Object.keys(input).length !== fields.length || fields.some((key) => !Object.hasOwn(input, key)))
    )
      throw new Error('observerAuthorityDenied')
    const value = structuredClone(input)
    const credential = await deps.authorize(id, signal)
    if (['activate', 'revoke', 'setRulesBoundary', 'enrollContinuation'].includes(method))
      deps.fenceRequests?.(id)
    const forward = async (signal: AbortSignal) => {
      const session = await deps.session(id, signal)
      const current = await deps.authorize(id, signal)
      if (JSON.stringify(current) !== JSON.stringify(credential)) throw new Error('observerAuthorityChanged')
      signal.throwIfAborted()
      return session.observerCommand(method, value, current, signal)
    }
    return deps.withSourceBudget ? deps.withSourceBudget(id, signal, forward) : forward(signal)
  }
  return {
    rebuildLocal: (id, input, signal) => call('rebuildLocal', id, input, signal),
    installRules: (id, input, signal) =>
      call('installRules', id, input, signal) as ReturnType<ObserverWriterPort['installRules']>,
    setRulesBoundary: (id, input, signal) =>
      call('setRulesBoundary', id, input, signal) as ReturnType<ObserverWriterPort['setRulesBoundary']>,
    bindLocalRebuild: (id, input, signal) =>
      call('bindLocalRebuild', id, input, signal) as ReturnType<ObserverWriterPort['bindLocalRebuild']>,
    enrollContinuation: (id, input, signal) =>
      call('enrollContinuation', id, input, signal) as ReturnType<ObserverWriterPort['enrollContinuation']>,
    activate: (id, input, signal) =>
      call('activate', id, input, signal) as ReturnType<ObserverWriterPort['activate']>,
    revoke: async (id, channel, destinationId, signal) => {
      await call('revoke', id, { channel, destinationId }, signal)
    },
    prepare: (id, input, signal) =>
      call('prepare', id, input, signal) as ReturnType<ObserverWriterPort['prepare']>,
    acknowledge: (id, input, signal) =>
      call('acknowledge', id, input, signal) as ReturnType<ObserverWriterPort['acknowledge']>,
  }
}
