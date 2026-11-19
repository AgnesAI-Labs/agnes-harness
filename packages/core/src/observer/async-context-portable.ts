import type { AsyncContext } from './async-context-types.js'

/**
 * Selected for any host without the `node` condition of `#async-context`. Such a host has no
 * asynchronous context primitive, so no scope propagates and `getStore` never returns a value. Every
 * Observer origin and birth capture then refuses and child association stays unknown, exactly as
 * when no Host producer is installed.
 */
export function createAsyncContext<T>(): AsyncContext<T> {
  return {
    run: (_value, work) => work(),
    getStore: () => undefined,
  }
}
