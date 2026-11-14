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
    ...strictReferences(port, lifetime, parent),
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

/** Own late factory results and all original calls, even when cancellation wins the reply. */
function strictReferences(
  port: PersistenceObserverReadPort,
  lifetime: ProviderLifetime,
  parent?: AbortSignal,
) {
  const originalWalk = port.openVerifiedWalk,
    originalRange = port.openAnchoredRange
  type Handle =
    | Awaited<ReturnType<NonNullable<PersistenceObserverReadPort['openVerifiedWalk']>>>
    | Awaited<ReturnType<NonNullable<PersistenceObserverReadPort['openAnchoredRange']>>>
  const run = <T>(caller: AbortSignal, work: (signal: AbortSignal) => Promise<T>) =>
    lifetime.run(work, parent ? AbortSignal.any([caller, parent]) : caller)
  async function open<T extends Handle>(caller: AbortSignal, factory: (signal: AbortSignal) => Promise<T>) {
    let close: (() => Promise<void>) | undefined
    try {
      return await run(caller, async (joined) => {
        const original = await factory(joined)
        let closed = false,
          active: Promise<unknown> | undefined
        const release = lifetime.own(async () => {
          const results = await Promise.allSettled([
            Promise.resolve().then(() => original.close()),
            active?.catch(() => undefined),
          ])
          joined.removeEventListener('abort', cancel)
          const errors = results.filter((r) => r.status === 'rejected').map((r) => r.reason)
          if (errors.length) throw new AggregateError(errors, 'Strict source reference close failed')
        })
        const closeOriginal = () => {
          closed = true
          return release()
        }
        close = closeOriginal
        const cancel = () => {
          void closeOriginal().catch(() => undefined)
        }
        joined.addEventListener('abort', cancel, { once: true })
        if (joined.aborted) {
          await closeOriginal()
          joined.throwIfAborted()
        }
        return {
          next(caller: AbortSignal) {
            if (closed || active) return Promise.reject(Error('strict source closed or busy'))
            if (caller.aborted) closed = true
            const work = Promise.resolve()
              .then(() =>
                run(caller, async (signal) => {
                  if (closed) throw Error('strict source closed')
                  const cancelNext = () => {
                    void closeOriginal().catch(() => undefined)
                  }
                  signal.addEventListener('abort', cancelNext, { once: true })
                  try {
                    return await original.next(signal)
                  } finally {
                    signal.removeEventListener('abort', cancelNext)
                  }
                }),
              )
              .finally(() => {
                active = undefined
              })
            active = work
            return work.catch(async (error) => {
              try {
                await closeOriginal()
              } catch (cleanup) {
                throw new AggregateError([error, cleanup], 'Strict source reference call failed')
              }
              throw error
            })
          },
          close: closeOriginal,
        } as T
      })
    } catch (error) {
      try {
        await close?.()
      } catch (cleanup) {
        throw new AggregateError([error, cleanup], 'Strict source reference open failed')
      }
      throw error
    }
  }
  return {
    ...(typeof originalWalk === 'function'
      ? {
          openVerifiedWalk: (key: string, toSeq: number, signal: AbortSignal) =>
            open(signal, (joined) => originalWalk.call(port, key, toSeq, joined)),
        }
      : {}),
    ...(typeof originalRange === 'function'
      ? {
          openAnchoredRange: async (
            key: string,
            input: Parameters<NonNullable<typeof port.openAnchoredRange>>[1],
            signal: AbortSignal,
          ) => {
            const value = captureRangeInput(input)
            return open(signal, (joined) => originalRange.call(port, key, value, joined))
          },
        }
      : {}),
  }
}

/** Snapshot closed data fields before dispatch; never invoke caller accessors across an await. */
function captureRangeInput(
  input: Parameters<NonNullable<PersistenceObserverReadPort['openAnchoredRange']>>[1],
) {
  if (
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    (Object.getPrototypeOf(input) !== Object.prototype && Object.getPrototypeOf(input) !== null)
  )
    throw RangeError('invalid strict range input')
  const properties = Object.getOwnPropertyDescriptors(input)
  if (
    Reflect.ownKeys(input).length !== 3 ||
    ['fromSeq', 'toSeq', 'endDigest'].some((field) => {
      const descriptor = Object.getOwnPropertyDescriptor(input, field)
      return !descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')
    })
  )
    throw RangeError('invalid strict range input')
  const fromSeq = properties.fromSeq.value,
    toSeq = properties.toSeq.value,
    endDigest = properties.endDigest.value
  if (
    typeof fromSeq !== 'number' ||
    !Number.isSafeInteger(fromSeq) ||
    fromSeq < 1 ||
    typeof toSeq !== 'number' ||
    !Number.isSafeInteger(toSeq) ||
    toSeq < fromSeq ||
    typeof endDigest !== 'string' ||
    !/^[0-9a-f]{64}$/.test(endDigest)
  )
    throw RangeError('invalid strict range input')
  return { fromSeq, toSeq, endDigest }
}
