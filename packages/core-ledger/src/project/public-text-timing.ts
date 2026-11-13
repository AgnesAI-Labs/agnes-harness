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
