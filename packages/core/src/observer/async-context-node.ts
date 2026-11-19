import { AsyncLocalStorage } from 'node:async_hooks'
import type { AsyncContext } from './async-context-types.js'

/** Selected by the `node` condition of `#async-context`. */
export function createAsyncContext<T>(): AsyncContext<T> {
  return new AsyncLocalStorage<T>()
}
