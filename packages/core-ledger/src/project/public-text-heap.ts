import { projectionGet as get, type ProjectionWork, projectionSet as set } from './projection-state.js'
import type { PublicTextCall } from './public-text-timing.js'

type Candidate = PublicTextCall & { id: string }
const cell = (at: number) => `timing/heap/${at}`
const position = (id: string) => `timing/position/${id}`
function precedes(left: Candidate | undefined, right: Candidate | undefined): boolean {
  if (!left) return false
  if (!right) return true
  return (
    left.order < right.order ||
    (left.order === right.order &&
      left.timing?.publicText !== 'present' &&
      right.timing?.publicText === 'present')
  )
}
function* swap(a: number, b: number): ProjectionWork<void> {
  const first = yield* get<Candidate>(cell(a)),
    second = yield* get<Candidate>(cell(b))
  if (!first || !second) throw Error('observerTimingIndexInvalid')
  yield* set(cell(a), second)
  yield* set(cell(b), first)
  yield* set(position(first.id), b)
  yield* set(position(second.id), a)
}
function* repair(at: number, length: number): ProjectionWork<void> {
  while (at > 0) {
    const parent = Math.floor((at - 1) / 2)
    if (!precedes(yield* get<Candidate>(cell(at)), yield* get<Candidate>(cell(parent)))) break
    yield* swap(parent, at)
    at = parent
  }
  while (at * 2 + 1 < length) {
    const left = at * 2 + 1,
      right = left + 1
    const child = precedes(yield* get<Candidate>(cell(right)), yield* get<Candidate>(cell(left)))
      ? right
      : left
    if (!precedes(yield* get<Candidate>(cell(child)), yield* get<Candidate>(cell(at)))) break
    yield* swap(at, child)
    at = child
  }
}
/** One shared heap transition for memory and persisted drivers; no collection is enumerated. */
export function* updatePublicTextHeap(id: string, call?: PublicTextCall): ProjectionWork<void> {
  const at = (yield* get<number | null>(position(id))) ?? undefined
  let length = (yield* get<number>('timing/length')) ?? 0
  if (!call || call.timing?.publicText === 'absent') {
    if (at === undefined) return
    const last = yield* get<Candidate>(cell(--length))
    yield* set(cell(length), null)
    yield* set('timing/length', length)
    yield* set(position(id), null)
    if (last && at < length) {
      yield* set(cell(at), last)
      yield* set(position(last.id), at)
      yield* repair(at, length)
    }
    return
  }
  const index = at ?? length
  if (at === undefined) yield* set('timing/length', ++length)
  yield* set(cell(index), { id, ...call })
  yield* set(position(id), index)
  yield* repair(index, length)
}
