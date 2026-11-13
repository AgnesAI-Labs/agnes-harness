import type { ObserverTiming, Timing } from '@agnes/protocol'
import { updatePublicTextHeap } from './public-text-heap.js'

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

/** Replace one invocation's evidence using the same bounded transition as persisted projection. */
export function setPublicTextCall(state: PublicTextIndex, id: string, call?: PublicTextCall): void {
  const work = updatePublicTextHeap(id, call)
  let step = work.next()
  while (!step.done) {
    const op = step.value
    const parts = op.key.split('/')
    const position = parts[1] === 'position'
    const key = position ? parts.slice(2).join('/') : Number(parts[2])
    if (op.operation === 'get') {
      step = work.next(
        op.key === 'timing/length'
          ? state.heap.length
          : position
            ? Object.hasOwn(state.positions, key)
              ? state.positions[key]
              : undefined
            : state.heap[Number(key)],
      )
    } else {
      if (op.key === 'timing/length') state.heap.length = op.value as number
      else if (position) {
        if (op.value === null) delete state.positions[key]
        else
          Object.defineProperty(state.positions, key, {
            value: op.value,
            enumerable: true,
            configurable: true,
            writable: true,
          })
      } else if (op.value !== null) state.heap[Number(key)] = op.value as PublicTextIndex['heap'][number]
      step = work.next()
    }
  }
}

export function indexedPublicTextTiming(state: Readonly<PublicTextIndex>): ObserverTiming {
  return publicTextTiming(state.heap.slice(0, 1))
}
