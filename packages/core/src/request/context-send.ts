import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import type { Provider, RequestBody } from '@agnes/protocol'
import { type ContextHistory, denied } from './context-history.js'

export type SendOptions = Parameters<Provider['infer']>[1]
type Cache = Map<string, readonly string[]>
type WireBinding = { history: ContextHistory; hash: string; check?: (() => void) | undefined }
type Generation = {
  key: string
  prepared: WeakMap<object, ContextHistory>
  wires: WeakMap<RequestBody, WireBinding>
}
const epochs = new WeakMap<Cache, Generation>()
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
    epochs.get(history.consumer)!.wires.set(wire, { history, check, hash: sha256Hex(canonicalJson(wire)) })
  }
}
export function bindPreparedWire(wire: RequestBody, preparedRequest: object) {
  const consumer = preparedConsumers.get(preparedRequest)
  if (!consumer) return
  const history = epochs.get(consumer)?.prepared.get(preparedRequest)
  if (!history) denied()
  bindWire(wire, history)
}

export function invalidateContext(cache: Map<string, readonly string[]>) {
  epochs.delete(cache)
  cache.clear()
}

export function selectRenderEpoch(
  cache: Map<string, readonly string[]>,
  authEpoch: string,
  sendEpoch: string,
) {
  const key = canonicalJson([authEpoch, sendEpoch])
  let generation = epochs.get(cache)
  if (generation?.key !== key) {
    cache.clear()
    generation = { key, prepared: new WeakMap(), wires: new WeakMap() }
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
export function contextProvider(provider: Provider, consumer: ContextHistory['consumer']): Provider {
  return new Proxy(provider, {
    get(target, key) {
      if (key === 'count') return async () => ({ source: 'unsupported' })
      if (key !== 'infer') {
        const value = Reflect.get(target, key, target)
        return typeof value === 'function' ? value.bind(target) : value
      }
      return (wire: RequestBody, options: SendOptions) => {
        const binding = epochs.get(consumer)?.wires.get(wire)
        if (
          !binding ||
          binding.history.consumer !== consumer ||
          !target.physicalSendGate ||
          binding.hash !== sha256Hex(canonicalJson(wire))
        )
          denied()
        binding.history.check()
        const beforePhysicalSend: NonNullable<SendOptions['beforePhysicalSend']> = async (attempt) => {
          const auth = await binding.history.beforeSend(attempt)
          binding.check?.()
          const caller = await options.beforePhysicalSend?.(attempt)
          const check = () => {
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
