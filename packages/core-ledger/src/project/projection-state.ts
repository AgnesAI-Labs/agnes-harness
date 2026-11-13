/** Storage-neutral bounded point/range operations. A transaction publishes all changes or none. */
export interface ObserverProjectionIndex {
  get<T>(key: string): Promise<T | undefined>
  set(key: string, value: unknown | null): Promise<void>
  next<T>(prefix: string, after?: string): Promise<[string, T] | undefined>
  floor<T>(prefix: string, at: string): Promise<[string, T] | undefined>
  transaction<T>(work: () => Promise<T>): Promise<T>
}
export type ProjectionInstruction =
  | { operation: 'get'; key: string }
  | { operation: 'set'; key: string; value: unknown }
export type ProjectionWork<T> = Generator<ProjectionInstruction, T, unknown>
export function* projectionGet<T>(key: string): ProjectionWork<T | undefined> {
  return (yield { operation: 'get', key }) as T | undefined
}
export function* projectionSet(key: string, value: unknown): ProjectionWork<void> {
  yield { operation: 'set', key, value }
}
export function runProjection<T>(work: ProjectionWork<T>, entries: Record<string, unknown>): T {
  let step = work.next()
  while (!step.done) {
    const instruction = step.value
    if (instruction.operation === 'set') {
      Object.defineProperty(entries, instruction.key, {
        value: instruction.value,
        enumerable: true,
        configurable: true,
        writable: true,
      })
      step = work.next()
    } else step = work.next(Object.hasOwn(entries, instruction.key) ? entries[instruction.key] : undefined)
  }
  return step.value
}
export async function runIndexedProjection<T>(
  work: ProjectionWork<T>,
  index: ObserverProjectionIndex,
  prefix: string,
): Promise<T> {
  let step = work.next()
  while (!step.done) {
    const instruction = step.value
    step =
      instruction.operation === 'get'
        ? work.next(await index.get(prefix + instruction.key))
        : (await index.set(prefix + instruction.key, instruction.value), work.next())
  }
  return step.value
}
export const projectionNumber = (value: number): string => String(value).padStart(16, '0')
