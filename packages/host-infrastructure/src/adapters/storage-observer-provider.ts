import type { PersistenceObserverReadPort } from '@agnes/extension-api'
import type { ProviderLifetime } from '@agnes/host-common/assemble/provider-lifetime'

/** Capability advertisement and a complete actual port are both required; conversation stays usable. */
export function admittedObserver(
  advertised: boolean | undefined,
  port: PersistenceObserverReadPort | undefined,
): PersistenceObserverReadPort | undefined {
  if (
    !advertised ||
    !port ||
    ['list', 'scanBounded', 'integrityAt', 'ancestry', 'pin', 'release'].some(
      (method) => typeof port[method as keyof PersistenceObserverReadPort] !== 'function',
    )
  )
    return undefined
  return port
}

/** All calls retain the provider receiver and combine caller, reference and provider cancellation. */
export function observerWithLifetime(
  port: PersistenceObserverReadPort,
  lifetime: ProviderLifetime,
  parent?: AbortSignal,
): PersistenceObserverReadPort {
  const run = <T>(signal: AbortSignal, operation: (signal: AbortSignal) => Promise<T>): Promise<T> =>
    Promise.resolve().then(() => lifetime.run(operation, parent ? AbortSignal.any([signal, parent]) : signal))
  return {
    list: (cursor, limit, signal) => run(signal, (joined) => port.list(cursor, limit, joined)),
    scanBounded: (key, query, signal) => run(signal, (joined) => port.scanBounded(key, query, joined)),
    integrityAt: (key, seq, signal) => run(signal, (joined) => port.integrityAt(key, seq, joined)),
    ancestry: (key, signal) => run(signal, (joined) => port.ancestry(key, joined)),
    pin: (input, signal) => run(signal, (joined) => port.pin(input, joined)),
    release: (reason, signal) => run(signal, (joined) => port.release(reason, joined)),
  }
}
