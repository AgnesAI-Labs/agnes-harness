import type { TurnMemory } from './session.js'

/** Read-only copies of an open turn, each mapped to the live turn it was taken from. */
const origins = new WeakMap<TurnMemory, TurnMemory>()

/**
 * A copy of the open turn that a speculative assembly may write to without touching the live turn.
 * Facts kept beside turn memory (unattended, time limit, limit notices, wrap-up) are keyed by the
 * live turn; reading them through `liveTurn` lets the copy assemble the same request as the turn.
 */
export function turnView(turn: TurnMemory): TurnMemory {
  const view = { ...turn }
  origins.set(view, liveTurn(turn))
  return view
}

/** The live turn a copy was taken from; a live turn is its own. */
export const liveTurn = (turn: TurnMemory): TurnMemory => origins.get(turn) ?? turn
