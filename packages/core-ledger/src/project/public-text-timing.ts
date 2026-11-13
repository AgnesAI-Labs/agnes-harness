import type { ObserverTiming, Timing } from '@agnes/protocol'

export type PublicTextSelectionState = {
  firstUnknownOrder: number | null
  selected: { order: number; ordinal: number | null; ms: number | null } | null
}
export const createPublicTextSelection = (): PublicTextSelectionState => ({
  firstUnknownOrder: null,
  selected: null,
})

/** Constant-size selection; callers supply a proven ordinal rather than retaining another order index. */
export function addPublicTextCall(
  state: PublicTextSelectionState,
  call: { order: number; ordinal: number | null; timing?: Timing },
): void {
  const presence = call.timing?.publicText
  if (presence !== 'present' && presence !== 'absent')
    state.firstUnknownOrder = Math.min(state.firstUnknownOrder ?? Infinity, call.order)
  if (presence === 'present' && (!state.selected || call.order < state.selected.order))
    state.selected = { order: call.order, ordinal: call.ordinal, ms: call.timing?.firstPublicTextMs ?? null }
}

export function selectedPublicTextTiming(state: Readonly<PublicTextSelectionState>): ObserverTiming {
  const base = {
    measurement: 'provider_entry_to_first_public_text' as const,
    firstPublicTextMs: null,
    callOrdinal: null,
  }
  if (
    state.firstUnknownOrder !== null &&
    (!state.selected || state.firstUnknownOrder <= state.selected.order)
  )
    return { ...base, observation: 'unknown' }
  if (!state.selected) return { ...base, observation: 'no_public_text' }
  if (state.selected.ordinal === null) return { ...base, observation: 'unknown' }
  return {
    ...base,
    firstPublicTextMs: state.selected.ms,
    callOrdinal: state.selected.ordinal,
    observation: state.selected.ms === null ? 'unknown' : 'observed',
  }
}

export function publicTextTiming(
  calls: readonly { order: number; ordinal: number | null; timing?: Timing }[],
): ObserverTiming {
  const state = createPublicTextSelection()
  for (const call of calls) addPublicTextCall(state, call)
  return selectedPublicTextTiming(state)
}

export type PublicTextCall = { order: number; ordinal: number | null; timing?: Timing }
export type PublicTextIndex = {
  heap: (PublicTextCall & { id: string })[]
  positions: Record<string, number>
}
export const createPublicTextIndex = (): PublicTextIndex => ({ heap: [], positions: {} })

function position(state: PublicTextIndex, id: string, at: number): void {
  Object.defineProperty(state.positions, id, {
    value: at,
    enumerable: true,
    configurable: true,
    writable: true,
  })
}
function swap(state: PublicTextIndex, a: number, b: number): void {
  const first = state.heap[a]
  const second = state.heap[b]
  if (!first || !second) throw new Error('observerTimingIndexInvalid')
  state.heap[a] = second
  state.heap[b] = first
  position(state, first.id, b)
  position(state, second.id, a)
}
function precedes(left: PublicTextCall | undefined, right: PublicTextCall | undefined): boolean {
  if (!left) return false
  if (!right) return true
  return (
    left.order < right.order ||
    (left.order === right.order &&
      left.timing?.publicText !== 'present' &&
      right.timing?.publicText === 'present')
  )
}
function repair(state: PublicTextIndex, at: number): void {
  while (at > 0) {
    const parent = Math.floor((at - 1) / 2)
    if (!precedes(state.heap[at], state.heap[parent])) break
    swap(state, parent, at)
    at = parent
  }
  while (at * 2 + 1 < state.heap.length) {
    const left = at * 2 + 1
    const right = left + 1
    const child = precedes(state.heap[right], state.heap[left]) ? right : left
    if (!precedes(state.heap[child], state.heap[at])) break
    swap(state, at, child)
    at = child
  }
}

/** Replace one invocation's evidence in O(log n); absent calls leave the candidate index. */
export function setPublicTextCall(state: PublicTextIndex, id: string, call?: PublicTextCall): void {
  const at = Object.hasOwn(state.positions, id) ? state.positions[id] : undefined
  if (!call || call.timing?.publicText === 'absent') {
    if (at === undefined) return
    const last = state.heap.pop()
    delete state.positions[id]
    if (last && at < state.heap.length) {
      state.heap[at] = last
      position(state, last.id, at)
      repair(state, at)
    }
    return
  }
  const index = at ?? state.heap.length
  state.heap[index] = { id, ...call }
  position(state, id, index)
  repair(state, index)
}

export function indexedPublicTextTiming(state: Readonly<PublicTextIndex>): ObserverTiming {
  return publicTextTiming(state.heap.slice(0, 1))
}
