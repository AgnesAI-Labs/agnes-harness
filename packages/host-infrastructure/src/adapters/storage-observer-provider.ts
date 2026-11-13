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
    ...(port.snapshot
      ? {
          snapshot: async (key: string, cut: number, signal: AbortSignal) => {
            let close!: () => Promise<void>
            const snapshot = await run(signal, async (joined) => {
              const value = await port.snapshot!(key, cut, joined)
              const cancel = () => {
                void close().catch(() => undefined)
              }
              close = lifetime.own(async () => {
                try {
                  await value.close()
                } finally {
                  joined.removeEventListener('abort', cancel)
                }
              })
              // Close begins on cancellation, before the owner's active-call drain. Some providers
              // release an active scan from close(), so waiting for calls first would deadlock.
              joined.addEventListener('abort', cancel, { once: true })
              if (joined.aborted) cancel()
              return value
            })
            return {
              scan: (query: Parameters<typeof snapshot.scan>[0], signal: AbortSignal) =>
                run(signal, (joined) => snapshot.scan(query, joined)),
              integrityAt: (seq: number, signal: AbortSignal) =>
                run(signal, (joined) => snapshot.integrityAt(seq, joined)),
              close: () => close(),
            }
          },
        }
      : {}),
    ...(port.privacyParents
      ? {
          privacyParents: (key: string, signal: AbortSignal) =>
            run(signal, (joined) => port.privacyParents!(key, joined)),
        }
      : {}),
    list: (cursor, limit, signal) => run(signal, (joined) => port.list(cursor, limit, joined)),
    scanBounded: (key, query, signal) => run(signal, (joined) => port.scanBounded(key, query, joined)),
    integrityAt: (key, seq, signal) => run(signal, (joined) => port.integrityAt(key, seq, joined)),
    ancestry: (key, signal) => run(signal, (joined) => port.ancestry(key, joined)),
    pin: (input, signal) => run(signal, (joined) => port.pin(input, joined)),
    release: (reason, signal) => run(signal, (joined) => port.release(reason, joined)),
  }
}
