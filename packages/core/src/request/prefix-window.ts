import type { LoopRequestOptions } from '@agnes/extension-api'
import { sessionIdentity } from '../loop/scope.js'
import type { SessionImpl } from '../step/session.js'
import type { Merged } from './contribute.js'
import { requestMemoryRevision } from './derive.js'
import { stageCatalogs } from './frozen-catalog.js'
import type { LedgerRequest } from './mint.js'

type Target = { route: string; model: string }
type SentPrefix = Pick<LedgerRequest, 'sections' | 'tools'> & {
  memoryRevision?: string
  compactionBoundary?: number
}
type Receipt = {
  prefix: SentPrefix
  seq: number
  target: Target
  current: (s: SessionImpl) => boolean
}

// A session object owns its receipt. A resumed session or a fork (even under
// the same textual key) must send a request of its own before sharing a prefix.
const receipts = new WeakMap<object, Receipt>()

/** Stage a window while deriving the request. Only a checked, durable sent stamp commits it. */
export function preparePrefix(
  s: SessionImpl,
  model: Target & { slot: string },
  merged: Merged,
  options: LoopRequestOptions,
) {
  if (model.slot !== 'primary') return
  const freeze = options.messages ? undefined : stageCatalogs(s, model, merged)
  const { key, lane, preset, toolFilter } = s
  const generation = s.d.surface.replaceGeneration
  const epoch = s.permissionContext.epoch
  const revision = s.state.securityRevision.get(lane)
  const current = (s: SessionImpl) =>
    !s.closingOrClosed &&
    s.key === key &&
    s.lane === lane &&
    s.preset === preset &&
    s.d.surface.replaceGeneration === generation &&
    s.toolFilter === toolFilter &&
    s.permissionContext.epoch === epoch &&
    !s.state.pendingReminder.has(lane) &&
    // A new turn starts before the provider can acknowledge its first request.
    // At that cut only the previous receipt is available. Later tool evidence
    // or a steer invalidates it until the next acknowledged request.
    (s.state.securityRevision.get(lane) === revision ||
      s.state.securityRevision.get(lane) === s.state.openTurn.get(lane)?.startSeq)

  return (request: LedgerRequest) => {
    freeze?.()
    receipts.delete(sessionIdentity(s))
    // A custom loop history is not the conversation visible to a private side question.
    if (options.messages || options.system !== undefined || !current(s)) return
    const memoryRevision = requestMemoryRevision(request)
    const compactionBoundary = s
      .surface()
      .findLast((node) => node.masked && request.messages.some((message) => message.seq === node.seq))
      ?.masked?.end
    const prefix = Object.freeze({
      sections: request.sections,
      tools: request.tools,
      ...(memoryRevision === undefined ? {} : { memoryRevision }),
      ...(compactionBoundary === undefined ? {} : { compactionBoundary }),
    })
    receipts.set(sessionIdentity(s), { prefix, seq: s.lastSeq, target: request.model, current })
  }
}

/** A receipt newer than the caller's history cut must not be exposed to that cut. */
export function sentPrefixOf(s: SessionImpl, target: Target, upto: number): SentPrefix | undefined {
  const receipt = receipts.get(sessionIdentity(s))
  if (
    !receipt ||
    receipt.seq > upto ||
    receipt.target.route !== target.route ||
    receipt.target.model !== target.model ||
    !receipt.current(s)
  )
    return
  return receipt.prefix
}
