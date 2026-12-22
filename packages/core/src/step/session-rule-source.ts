import type { Event } from '@agnes/core-common/types'
import {
  INPUT_DELIVERED_BY_EVENT,
  inlineDeliveredBy,
  inputDeliveredByOf,
} from '@agnes/core-ledger/log/delivery-marker'
import { scanPages } from '@agnes/core-ledger/log/scan-pages'
import type { UserMessage } from '@agnes/protocol'
import { isParentAgentInput } from '@agnes/protocol/input-author'
import type { SessionImpl } from './session.js'

type Sources = {
  through: number
  revision: number
  marked: ReadonlySet<string>
  awaiting: boolean
  legacyPrompts?: boolean
  explicitFrom?: number
  delegated?: number
}
const cache = new WeakMap<SessionImpl, { through: number; result: Promise<Sources> }>()
// Input delivery markers follow the messages they name in the same atomic commit.
// Read up to the committed horizon even when checking evidence for an older cut.
export function ruleSources(s: SessionImpl): Promise<Sources> {
  const through = s.lastSeq
  const previous = cache.get(s)
  if (previous?.through === through) return previous.result
  const result = (async () => {
    const prior = await previous?.result
    const state: Sources = prior
      ? { ...prior }
      : { through: s.d.log.parent?.boundarySeq ?? 0, revision: 0, marked: new Set(), awaiting: false }
    let additions: Set<string> | undefined
    for await (const page of scanPages((q) => s.scan(q), {
      type: ['session/start', 'user/message', INPUT_DELIVERED_BY_EVENT, 'x/core/human-fork'],
      fromSeq: state.through + 1,
      toSeq: through,
    })) {
      for (const event of page) {
        const data = event.data as Partial<UserMessage> & {
          delegation?: unknown
          parent?: unknown
          fork?: unknown
        }
        if (event.type === 'user/message') {
          if (isParentAgentInput(event.actor.attrs)) state.explicitFrom ??= event.seq
          if (state.awaiting && (data.kind ?? 'prompt') === 'prompt') {
            state.delegated = event.seq
            state.awaiting = false
          }
          continue
        }
        if (event.origin !== 'system' || event.trust !== 'trusted') continue
        if (event.type === 'session/start') {
          state.awaiting = !!(data.delegation || data.parent || data.fork)
          state.legacyPrompts = !!data.delegation
        }
        if (event.type === 'x/core/human-fork') state.awaiting = state.legacyPrompts = false
        const marker = inputDeliveredByOf(event)
        if (marker) {
          additions ??= new Set(state.marked)
          for (const id of marker.messageIds) additions.add(id)
          state.revision = event.seq
        }
      }
    }
    if (additions) state.marked = additions
    state.through = through
    return state
  })()
  cache.set(s, { through, result })
  void result.catch(() => {
    if (cache.get(s)?.result === result) cache.delete(s)
  })
  return result
}

export function directRuleMessage(row: Event, sources: Sources): boolean {
  const data = row.data as UserMessage | null
  return (
    row.type === 'user/message' &&
    row.origin === 'principal' &&
    row.trust === 'trusted' &&
    typeof row.surfaceOp !== 'object' &&
    !['agent', 'system', 'extension'].includes(row.actor.role) &&
    !isParentAgentInput(row.actor.attrs) &&
    row.actor.attrs?.inputAuthor !== 'application' &&
    row.actor.attrs?.interaction !== 'unattended' &&
    !!data &&
    !inlineDeliveredBy(row, data).deliveredBy &&
    !sources.marked.has(row.id) &&
    row.seq !== sources.delegated &&
    !(
      sources.legacyPrompts &&
      row.seq < (sources.explicitFrom ?? Infinity) &&
      (data.kind ?? 'prompt') === 'prompt'
    ) &&
    ['prompt', 'steer', 'follow_up'].includes(data.kind ?? 'prompt')
  )
}
