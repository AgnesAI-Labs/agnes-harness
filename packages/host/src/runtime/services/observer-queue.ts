import type { ObserverAuthority } from './observer-authority.js'

export function queueObserverCommands(
  port: ObserverAuthority,
  flush: (id: string, signal: AbortSignal) => Promise<void>,
): ObserverAuthority {
  const tails = new Map<string, Promise<unknown>>()
  const enqueue = <T>(
    id: string,
    signal: AbortSignal,
    work: () => Promise<T>,
    witness = true,
  ): Promise<T> => {
    signal.throwIfAborted()
    const previous = tails.get(id) ?? Promise.resolve()
    const pending = previous
      .catch(() => undefined)
      .then(async () => {
        signal.throwIfAborted()
        try {
          const result = await work()
          if (witness) await flush(id, signal)
          return result
        } catch (error) {
          // Best-effort witness reconciliation never hides the original failed operation.
          if (witness) await flush(id, signal).catch(() => undefined)
          throw error
        }
      })
    tails.set(id, pending)
    const settled = pending.finally(() => {
      if (tails.get(id) === pending) tails.delete(id)
    })
    return new Promise<T>((resolve, reject) => {
      const abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      settled.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
      if (signal.aborted) abort()
    })
  }
  const submit = <T, R>(id: string, input: T, signal: AbortSignal, work: (copy: T) => Promise<R>) => {
    const copy = structuredClone(input)
    return enqueue(id, signal, () => work(copy))
  }
  return {
    initializeLocal: port.initializeLocal,
    reconcileLocal: (id, signal) => enqueue(id, signal, () => port.reconcileLocal(id, signal), false),
    rebuildLocal: (id, input, signal) => {
      const copy = structuredClone(input)
      return enqueue(id, signal, () => port.rebuildLocal(id, copy, signal), false)
    },
    installRules: (id, input, signal) =>
      submit(id, input, signal, (copy) => port.installRules(id, copy, signal)),
    setRulesBoundary: (id, input, signal) =>
      submit(id, input, signal, (copy) => port.setRulesBoundary(id, copy, signal)),
    bindLocalRebuild: (id, input, signal) =>
      submit(id, input, signal, (copy) => port.bindLocalRebuild(id, copy, signal)),
    enrollContinuation: (id, input, signal) =>
      submit(id, input, signal, (copy) => port.enrollContinuation(id, copy, signal)),
    activate: (id, input, signal) => submit(id, input, signal, (copy) => port.activate(id, copy, signal)),
    revoke: (id, channel, destinationId, signal) =>
      enqueue(id, signal, () => port.revoke(id, channel, destinationId, signal)),
    prepare: (id, input, signal) => submit(id, input, signal, (copy) => port.prepare(id, copy, signal)),
    acknowledge: (id, input, signal) =>
      submit(id, input, signal, (copy) => port.acknowledge(id, copy, signal)),
    admitRequest: port.admitRequest,
  }
}
