type Base = { descriptor: PropertyDescriptor | undefined; value: unknown }
type Layer = {
  base: Base
  method: unknown
  handler: ((...args: unknown[]) => unknown) | undefined
  previous: Layer | undefined
  next: Layer | undefined
}
const active = new WeakMap<object, Map<string, Layer>>()

export function hasCustomOutputMethod<T extends object>(stream: T, key: keyof T & string, stock: unknown) {
  const layer = active.get(stream)?.get(key)
  if (layer && layer.method === stream[key]) return !!layer.base.descriptor || layer.base.value !== stock
  return Object.hasOwn(stream, key) || stream[key] !== stock
}

export function canInstallOutputHook(stream: object, key: string) {
  const own = Object.getOwnPropertyDescriptor(stream, key)
  return own ? !!(own.configurable || own.writable) : Object.isExtensible(stream)
}

export function checkOutputHooks(stream: object, keys: readonly string[]) {
  for (const key of keys) {
    if (!canInstallOutputHook(stream, key)) throw new TypeError(`Cannot install output hook: ${key}`)
  }
}

function setMethod(stream: object, key: string, method: unknown, descriptor?: PropertyDescriptor) {
  Object.defineProperty(
    stream,
    key,
    descriptor?.writable
      ? { value: method }
      : {
          value: method,
          configurable: true,
          writable: true,
          enumerable: descriptor?.enumerable ?? true,
        },
  )
}

// Each wrapper resolves its predecessor at call time. Removing a middle layer
// rewires the successor without reinstalling it or disturbing a host replacement.
export function outputHooks<T extends object>(stream: T) {
  const installed = new Map<string, Layer>()
  function below(layer: Layer) {
    return layer.previous ? layer.previous.method : layer.base.value
  }
  function previous<K extends keyof T & string>(key: K) {
    return ((...args: unknown[]) => {
      const layer = installed.get(key)
      const method = layer ? below(layer) : stream[key]
      return Reflect.apply(method as (...args: unknown[]) => unknown, stream, args)
    }) as T[K]
  }
  function install(entries: Partial<T>) {
    checkOutputHooks(stream, Object.keys(entries))
    const heads = active.get(stream) ?? new Map<string, Layer>()
    active.set(stream, heads)
    const restore = () => {
      for (const [key, layer] of [...installed].reverse()) {
        if (!layer.handler) continue
        layer.handler = undefined
        const { next, previous, base } = layer
        if (next) next.previous = previous
        layer.next = undefined
        if (previous) previous.next = next
        if (heads.get(key) !== layer) continue
        if (previous) heads.set(key, previous)
        else heads.delete(key)
        if (Object.getOwnPropertyDescriptor(stream, key)?.value !== layer.method) continue
        if (previous) setMethod(stream, key, previous.method, Object.getOwnPropertyDescriptor(stream, key))
        else if (base.descriptor) Object.defineProperty(stream, key, base.descriptor)
        else Reflect.deleteProperty(stream, key)
      }
      if (!heads.size && active.get(stream) === heads) active.delete(stream)
    }
    try {
      for (const [key, method] of Object.entries(entries)) {
        const descriptor = Object.getOwnPropertyDescriptor(stream, key)
        const head = heads.get(key)
        const previous = head && descriptor?.value === head.method ? head : undefined
        const base = previous?.base ?? { descriptor, value: Reflect.get(stream, key) }
        const layer: Layer = {
          method: undefined,
          base,
          previous,
          next: undefined,
          handler: method as (...args: unknown[]) => unknown,
        }
        layer.method = function (this: unknown, ...args: unknown[]) {
          return Reflect.apply((layer.handler ?? below(layer)) as (...args: unknown[]) => unknown, this, args)
        }
        setMethod(stream, key, layer.method, descriptor)
        if (previous) previous.next = layer
        installed.set(key, layer)
        heads.set(key, layer)
      }
    } catch (error) {
      restore()
      throw error
    }
    return restore
  }
  return { previous, install }
}
