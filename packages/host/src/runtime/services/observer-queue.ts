import type { ObserverAuthority, ObserverExecution } from './observer-authority.js'
import { observerDenied, observerInput } from './observer-writer.js'

export function queueObserverCommands(
  port: Omit<ObserverAuthority, 'executeDelivery' | 'executeCommand'>,
  flush: (id: string, signal: AbortSignal) => Promise<void>,
): ObserverAuthority {
  const tails = new Map<string, Promise<unknown>>()
  const execute = <T>(
    id: string,
    signal: AbortSignal,
    work: () => Promise<T>,
    witness = true,
  ): ObserverExecution<T> => {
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
    const result = new Promise<T>((resolve, reject) => {
      const abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      settled.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
      if (signal.aborted) abort()
    })
    return {
      result,
      drained: settled.then(
        () => undefined,
        () => undefined,
      ),
    }
  }
  const enqueue = <T>(id: string, signal: AbortSignal, work: () => Promise<T>, witness = true) =>
    execute(id, signal, work, witness).result
  const submit = <T, R>(id: string, input: T, signal: AbortSignal, work: (copy: T) => Promise<R>) => {
    const copy = structuredClone(input)
    return enqueue(id, signal, () => work(copy))
  }
  return {
    executeCommand: (id, operation, input, signal) => {
      const copy = structuredClone(input)
      return execute(
        id,
        signal,
        () => forward(port, id, operation, copy, signal),
        !['admitRequest', 'rebuildLocal', 'reconcileLocal'].includes(operation),
      )
    },
    executeDelivery: (id, operation, input, signal) => {
      const copy = structuredClone(input)
      return execute(id, signal, () =>
        operation === 'prepare'
          ? port.prepare(id, copy as Parameters<typeof port.prepare>[1], signal)
          : port.acknowledge(id, copy as Parameters<typeof port.acknowledge>[1], signal),
      )
    },
    origin: port.origin,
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

function forward(
  port: Omit<ObserverAuthority, 'executeDelivery' | 'executeCommand'>,
  id: string,
  operation: Parameters<ObserverAuthority['executeCommand']>[1],
  input: unknown,
  signal: AbortSignal,
): Promise<unknown> {
  if (operation === 'admitRequest') {
    const args = observerInput(input as { grant: import('@agnes/protocol').ObserverGrant; attempt: string }, [
      'grant',
      'attempt',
    ])
    if (typeof args.attempt !== 'string' || args.attempt.length > 128) observerDenied()
    return port.admitRequest(id, args.grant, signal, () => ({ attempt: args.attempt }))
  }
  if (operation === 'revoke') {
    const args = observerInput(
      input as { channel: Parameters<typeof port.revoke>[1]; destinationId: string },
      ['channel', 'destinationId'],
    )
    return port.revoke(id, args.channel, args.destinationId, signal)
  }
  if (operation === 'reconcileLocal') {
    observerInput(input, [])
    return port.reconcileLocal(id, signal)
  }
  return port[operation](id, input as never, signal)
}
