import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import type { Provider, RequestBody } from '@agnes/protocol'
import { type ContextHistory, denied } from './context-history.js'

export type SendOptions = Parameters<Provider['infer']>[1]
type Cache = Map<string, readonly string[]>
type WireBinding = { route: string; history: ContextHistory; hash: string; check?: (() => void) | undefined }
type Generation = {
  key: string
  counts: AbortController
  prepared: WeakMap<object, ContextHistory>
  wires: WeakMap<RequestBody, WireBinding>
}
const providers = new WeakMap<Cache, Provider>()
function routeStamp(provider: Provider | undefined, wire: RequestBody) {
  return canonicalJson([wire.route, wire.model, provider?.describeRoute?.(wire.route, wire.model) ?? null])
}
const epochs = new WeakMap<Cache, Generation>()
const primaryWires = new WeakSet<RequestBody>()
const preparedConsumers = new WeakMap<object, Cache>()

export function rememberHistory<T extends object>(output: T, history?: ContextHistory): T {
  if (history) {
    history.check()
    preparedConsumers.set(output, history.consumer)
    epochs.get(history.consumer)!.prepared.set(output, history)
  }
  return output
}
export function bindWire(wire: RequestBody, history?: ContextHistory, check?: () => void) {
  if (history) {
    history.check()
    epochs.get(history.consumer)!.wires.set(wire, {
      history,
      check,
      route: routeStamp(providers.get(history.consumer), wire),
      hash: sha256Hex(canonicalJson(wire)),
    })
  }
}
export function bindPreparedWire(wire: RequestBody, preparedRequest: object) {
  const consumer = preparedConsumers.get(preparedRequest)
  if (!consumer) return
  const history = epochs.get(consumer)?.prepared.get(preparedRequest)
  if (!history) denied()
  bindWire(wire, history)
  primaryWires.add(wire)
}

export function invalidateContext(cache: Map<string, readonly string[]>) {
  const generation = epochs.get(cache)
  epochs.delete(cache)
  cache.clear()
  generation?.counts.abort()
}

export function selectRenderEpoch(
  cache: Map<string, readonly string[]>,
  authEpoch: string,
  sendEpoch: string,
) {
  const key = canonicalJson([authEpoch, sendEpoch])
  let generation = epochs.get(cache)
  if (generation?.key !== key) {
    invalidateContext(cache)
    generation = { key, counts: new AbortController(), prepared: new WeakMap(), wires: new WeakMap() }
    epochs.set(cache, generation)
  }
  const current = () => epochs.get(cache) === generation
  return {
    current,
    invalidate() {
      if (current()) {
        invalidateContext(cache)
      }
    },
  }
}

/** Protect all consumers of the session provider, including extension paths that
 * do not yet know how to freeze history. Such a call has no bound wire. */
export function contextProvider(
  provider: Provider,
  consumer: ContextHistory['consumer'],
  bindPrimary?: () => ((attemptId: string) => Promise<void | (() => void)>) | undefined,
): Provider {
  providers.set(consumer, provider)
  function bound(wire: RequestBody) {
    const binding = epochs.get(consumer)?.wires.get(wire)
    if (!binding || binding.history.consumer !== consumer || binding.hash !== sha256Hex(canonicalJson(wire)))
      denied()
    binding.history.check()
    return binding
  }
  return new Proxy(provider, {
    get(target, key) {
      if (key === 'count')
        return async (wire: RequestBody, options: { signal: AbortSignal }) => {
          const binding = bound(wire)
          options.signal.throwIfAborted()
          const signal = AbortSignal.any([options.signal, epochs.get(consumer)!.counts.signal])
          const snapshot = structuredClone(wire)
          const refresh = await binding.history.recheck()
          const check = () => {
            options.signal.throwIfAborted()
            if (
              epochs.get(consumer)?.wires.get(wire) !== binding ||
              binding.hash !== sha256Hex(canonicalJson(wire)) ||
              binding.route !== routeStamp(target, snapshot)
            )
              denied()
            binding.check?.()
            refresh()
          }
          check()
          if (!target.count) return { source: 'unsupported' }
          const result = await target.count(snapshot, { signal })
          check()
          return result
        }
      if (key !== 'infer') {
        const value = Reflect.get(target, key, target)
        return typeof value === 'function' ? value.bind(target) : value
      }
      return (wire: RequestBody, options: SendOptions) => {
        const binding = bound(wire)
        if (!target.physicalSendGate) denied()
        const authorizePrimary = primaryWires.has(wire) ? bindPrimary?.() : undefined
        const beforePhysicalSend: NonNullable<SendOptions['beforePhysicalSend']> = async (
          attempt,
          transport,
        ) => {
          if (attempt.route !== wire.route || attempt.model !== wire.model) denied()
          const auth = await binding.history.beforeSend(attempt)
          binding.check?.()
          const primary = await authorizePrimary?.(attempt.attemptId)
          const caller = await options.beforePhysicalSend?.(attempt, transport)
          const check = () => {
            if (
              binding.route !== routeStamp(target, wire) ||
              epochs.get(consumer)?.wires.get(wire) !== binding
            )
              denied()
            if (primary) primary()
            caller?.()
            auth?.()
            binding.check?.()
            options.signal.throwIfAborted()
          }
          check()
          return check
        }
        return target.infer(structuredClone(wire), { ...options, beforePhysicalSend })
      }
    },
  })
}
