import type { Failure } from '@agnes/cua-contract'

// One ordered, synthetic session. Numbers are local aliases, never handles or text.
type Observation = {
  method: 'getState'
  window: number
  focused: number | null
  truncated: boolean
  occluded?: boolean
  readbackOf?: number
}

type Write = {
  method: 'typeText' | 'invoke' | 'getApp'
  window: number
  operation: number
  receipt: { dispatched: boolean } | 'lost' | Extract<Failure, 'DENIED' | 'NOT_RUNNING' | 'USER_BUSY'>
  // Independent receiver evidence may survive a lost reply.
  dispatched?: boolean
  sideEffects?: number
}

type Count = number | 'unknown'

function add(total: Count, value: number | undefined): Count {
  return total === 'unknown' || value === undefined ? 'unknown' : total + value
}

// Dispatches count writes only. A dispatch receipt proves neither a change nor a readback.
export function replay(events: readonly (Observation | Write)[]) {
  const targets = new Map<number, number>()
  let focused: number | undefined
  let reads = 0
  let truncatedReads = 0
  let occludedReads: Count = 0
  let focusChanges: Count = 0
  let dispatches: Count = 0
  let lostReceipts = 0
  let readbacks = 0
  let sideEffects: Count = 0
  for (const event of events) {
    if (event.method === 'getState') {
      reads++
      if (event.truncated) truncatedReads++
      if (event.occluded === undefined) occludedReads = 'unknown'
      else if (event.occluded) occludedReads = add(occludedReads, 1)
      if (event.focused === null) focusChanges = 'unknown'
      else {
        if (focused !== undefined && focused !== event.focused) focusChanges = add(focusChanges, 1)
        focused = event.focused
      }
      if (event.readbackOf !== undefined && targets.get(event.readbackOf) === event.window) readbacks++
      continue
    }
    if (targets.has(event.operation)) throw Error('duplicate operation')
    targets.set(event.operation, event.window)
    if (event.receipt === 'lost') lostReceipts++
    const reported = typeof event.receipt === 'object' ? event.receipt.dispatched : undefined
    if (reported !== undefined && event.dispatched !== undefined && reported !== event.dispatched)
      throw Error('conflicting dispatch evidence')
    const sent = reported ?? event.dispatched
    dispatches = add(dispatches, sent === undefined ? undefined : Number(sent))
    const count = event.sideEffects
    if (count !== undefined && (!Number.isSafeInteger(count) || count < 0 || (sent === false && count > 0)))
      throw Error('invalid side effects')
    sideEffects = add(sideEffects, count)
  }
  return {
    reads,
    truncatedReads,
    occludedReads,
    focusChanges,
    dispatches,
    lostReceipts,
    readbacks,
    sideEffects,
  }
}
