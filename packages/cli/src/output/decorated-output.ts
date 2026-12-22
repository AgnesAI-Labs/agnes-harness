import type { Writable } from 'node:stream'

type Listener = (...args: unknown[]) => void
type Registration = { event: string | symbol; listener: Listener; wrapped: Listener }

/** Deliver backpressure and lifecycle events from the same stream that accepted the write. */
export function decoratedOutputView(target: Writable, write: Writable['write']) {
  const registrations = new Set<Registration>()
  function remove(item: Registration) {
    target.off(item.event, item.wrapped)
    registrations.delete(item)
  }
  function clear(event?: string | symbol) {
    for (const item of registrations) if (event === undefined || event === item.event) remove(item)
  }
  const stream: Writable = new Proxy(target, {
    get(source, key) {
      if (key === 'write') return write
      switch (key) {
        case 'on':
        case 'addListener':
        case 'once':
        case 'prependListener':
        case 'prependOnceListener':
          return (event: string | symbol, listener: Listener) => {
            const wrapped: Listener = (...args) => {
              if (key === 'once' || key === 'prependOnceListener') remove(item)
              listener.apply(stream, args)
            }
            const item = { event, listener, wrapped }
            if (key === 'prependListener' || key === 'prependOnceListener')
              target.prependListener(event, wrapped)
            else target.on(event, wrapped)
            registrations.add(item)
            return stream
          }
        case 'off':
        case 'removeListener':
          return (event: string | symbol, listener: Listener) => {
            const item = [...registrations].findLast(
              (item) => item.event === event && item.listener === listener,
            )
            if (item) remove(item)
            return stream
          }
        case 'removeAllListeners':
          return (event?: string | symbol) => {
            clear(event)
            return stream
          }
      }
      const value = Reflect.get(source, key, source)
      return typeof value === 'function' ? value.bind(source) : value
    },
  })
  return { stream, release: () => clear() }
}
