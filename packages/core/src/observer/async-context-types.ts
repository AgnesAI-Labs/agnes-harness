/**
 * One value carried along a single asynchronous continuation. The Observer origin scopes use it as a
 * capability: only work started inside `run` can read the value back.
 */
export type AsyncContext<T> = {
  run<R>(value: T, work: () => R): R
  getStore(): T | undefined
}
