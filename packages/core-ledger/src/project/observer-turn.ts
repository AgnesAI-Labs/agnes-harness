import {
  type CostLedger,
  type EventEnvelope,
  jcs,
  type ObserverUsageRecord,
  sha256Hex,
  TOKEN_BUCKETS,
  validateAgainst,
} from '@agnes/protocol'
import { ObserverUsageRecord as RecordSchema } from '@agnes/protocol/gen/session-v1'
import { costTimingRefinement } from './call-timing.js'
import { accountUsage, type ObserverProjectionCall } from './observer-turn-accounting.js'
import { type ObserverTurnHeader, observerRecordBytes } from './observer-usage.js'
import {
  projectionGet as get,
  type ProjectionWork,
  projectionNumber,
  projectionSet as set,
} from './projection-state.js'
import { updatePublicTextHeap } from './public-text-heap.js'
import { type PublicTextCall, publicTextTiming } from './public-text-timing.js'
import { sameJcsValue } from './same-jcs.js'
import { createUsageAccountingState, usageAccountingCost, usageAccountingView } from './usage-accounting.js'

export { type ObserverProjectionCall, observerProjectionCallView } from './observer-turn-accounting.js'

const hash = (value: unknown) => sha256Hex(jcs(value))
/** Every event re-verifies its turn's rules snapshot; the same canonical text keeps its digest. */
const rulesDigests = new Map<string, string>()
// The last verified rules, kept as the parse of their canonical text, answer a repeat unserialized.
let lastRules: { canonical: unknown; digest: string } | undefined
const rulesHash = (rules: unknown): string => {
  if (lastRules && sameJcsValue(rules, lastRules.canonical)) return lastRules.digest
  const text = jcs(rules)
  let digest = rulesDigests.get(text)
  if (digest === undefined) {
    digest = sha256Hex(text)
    if (rulesDigests.size >= 4) rulesDigests.clear()
    rulesDigests.set(text, digest)
  }
  lastRules = { canonical: JSON.parse(text), digest }
  return digest
}
type Range = { start: number; end: number | null }
type Category = keyof ObserverUsageRecord['tools']
type PendingTool = { category: Category; ts: string }
function* ownsInvocation(state: ObserverTurnHeader, seq: number): ProjectionWork<boolean> {
  let low = 0,
    high = state.rangeCount
  while (low < high) {
    const middle = Math.floor((low + high) / 2),
      range = yield* get<Range>(`range/${middle}`)
    if ((range?.start ?? Infinity) <= seq) low = middle + 1
    else high = middle
  }
  const range = yield* get<Range>(`range/${low - 1}`)
  return !!range && (range.end === null || seq < range.end)
}
function* ownsCost(state: ObserverTurnHeader, row: CostLedger): ProjectionWork<boolean> {
  if (yield* get(`foreign/${row.effectId}`)) return false
  if (row.invocationSeq !== undefined && !(yield* ownsInvocation(state, row.invocationSeq))) return false
  if (row.sourceTurn !== undefined && !(yield* get(`physical/${row.sourceTurn}`))) return false
  return (
    !!(yield* get(`effect/${row.effectId}`)) ||
    row.invocationSeq !== undefined ||
    row.sourceTurn !== undefined ||
    state.active
  )
}
function* snapshot(state: ObserverTurnHeader, sourceCut: number): ProjectionWork<ObserverUsageRecord> {
  if (
    !state.startedAt ||
    !state.endedAt ||
    state.binding !== state.rulesDigest ||
    state.rulesSeenSeq === null
  )
    throw Error('projectionRulesUnavailable')
  const cost = usageAccountingCost(state.accounting),
    tokens = usageAccountingView(state.accounting).observedTokens
  if (state.pendingInferenceCount) {
    for (const key of TOKEN_BUCKETS) tokens[key] = { state: 'unknown', value: null }
    cost.credits = cost.usdMicros = null
    cost.complete = cost.creditsComplete = false
  }
  const selected = yield* get<PublicTextCall>('timing/heap/0')
  const record: ObserverUsageRecord = {
    schemaVersion: 1,
    streamId: state.streamId,
    turnId: hash([state.streamId, state.turnStartSeq]),
    sourceCut,
    revision: sourceCut,
    recordId: hash([state.streamId, state.turnStartSeq, sourceCut, 1]),
    rulesDigest: state.rulesDigest,
    policyVersion: state.rules.redactionVersion,
    startedAt: new Date(state.startedAt).toISOString(),
    endedAt: new Date(state.endedAt).toISOString(),
    elapsedMs: Math.max(0, Date.parse(state.endedAt) - Date.parse(state.startedAt)),
    endReason: state.endReason,
    complete: state.ended && state.endReason !== 'parked',
    tokens,
    cost,
    timing: publicTextTiming(selected ? [selected] : []),
    tools: structuredClone(state.tools),
    process: { ...state.process },
  }
  for (const category of Object.keys(state.pendingToolCounts) as Category[])
    if (state.pendingToolCounts[category]) {
      record.tools[category].durationMs = null
      record.tools[category].errors = null
    }
  if (!validateAgainst(RecordSchema, record).ok) throw Error('observerRecordInvalid')
  observerRecordBytes(record)
  return record
}
function* settleInference(state: ObserverTurnHeader, effectId: string): ProjectionWork<void> {
  if (yield* get(`pending/${effectId}`)) {
    yield* set(`pending/${effectId}`, null)
    state.pendingInferenceCount--
  }
}
function* selectCall(call: ObserverProjectionCall): ProjectionWork<void> {
  yield* updatePublicTextHeap(call.effectId, {
    order: call.orderKnown ? call.order : 0,
    ordinal: call.ordinal,
    ...(call.orderKnown && call.timing ? { timing: call.timing } : {}),
  })
}
/** The single owning turn transition. Drivers differ only in collection persistence. */
export function* observerTurnEvent(
  state: ObserverTurnHeader,
  event: Readonly<EventEnvelope>,
): ProjectionWork<ObserverUsageRecord | undefined> {
  if (state.version !== 2 || rulesHash(state.rules) !== state.rulesDigest)
    throw Error('projectionRulesUnavailable')
  if (event.seq <= state.lastSeq) throw Error('observerSourceOrder')
  state.lastSeq = event.seq
  const data = event.data as Record<string, unknown>
  if (event.type === 'session/start' && data.parent && event.seq < state.turnStartSeq) {
    state.rulesSeenSeq = null
    state.boundary = null
    state.identity = null
    state.identityConflict = false
  }
  if (event.type === 'x/observer/rules') {
    if (data.rulesDigest === state.rulesDigest) {
      if (rulesHash(data.rules) !== state.rulesDigest) throw Error('projectionConflict')
      state.rulesSeenSeq ??= event.seq
    }
    return
  }
  if (event.type === 'x/observer/rules-boundary') {
    if (typeof data.rulesDigest === 'string' && typeof data.effectiveAfterSeq === 'number')
      state.boundary = {
        rulesDigest: data.rulesDigest,
        effectiveAfterSeq: data.effectiveAfterSeq,
        seq: event.seq,
      }
    return
  }
  if (event.type === 'x/observer/identity') {
    const identity = {
      streamId: String(data.streamId),
      rulesDigest: String(data.rulesDigest),
      rulesEventSeq: Number(data.rulesEventSeq),
    }
    if (state.identity && jcs(state.identity) !== jcs(identity)) state.identityConflict = true
    state.identity = identity
    if (state.startedAt && (identity.streamId !== state.streamId || state.identityConflict))
      throw Error('projectionConflict')
    if (
      !state.boundary &&
      data.rulesDigest === state.rulesDigest &&
      data.rulesEventSeq === state.rulesSeenSeq
    )
      state.boundary = { rulesDigest: state.rulesDigest, effectiveAfterSeq: event.seq, seq: event.seq }
    return
  }
  if (
    event.type === 'x/observer/rebuild-binding' &&
    typeof data.fromSeq === 'number' &&
    typeof data.toSeq === 'number' &&
    data.fromSeq <= state.turnStartSeq &&
    data.toSeq >= state.turnStartSeq
  ) {
    state.boundary = {
      rulesDigest: String(data.rulesDigest),
      effectiveAfterSeq: data.fromSeq - 1,
      seq: event.seq,
    }
    return
  }
  if (event.type === 'turn/start') {
    if (state.lane !== null && (event.lane ?? 'main') !== state.lane) return
    const previous = yield* get<Range>(`range/${state.rangeCount - 1}`)
    if (previous && previous.end === null)
      yield* set(`range/${state.rangeCount - 1}`, { ...previous, end: event.seq })
    if (event.seq === state.turnStartSeq) {
      if (data.trigger === 'approval-resume') throw Error('observerLogicalTurnRequired')
      if (state.identityConflict || (state.identity && state.identity.streamId !== state.streamId))
        throw Error('projectionConflict')
      if (
        !state.boundary ||
        state.boundary.effectiveAfterSeq >= event.seq ||
        state.boundary.rulesDigest !== state.rulesDigest ||
        state.rulesSeenSeq === null
      )
        throw Error('projectionRulesUnavailable')
      state.binding = state.boundary.rulesDigest
      state.startedAt = event.ts
      state.lane = event.lane ?? 'main'
      yield* set(`physical/${Number(data.turn)}`, true)
      yield* set(`range/${state.rangeCount++}`, { start: event.seq, end: null })
      state.active = true
    } else if (
      data.trigger === 'approval-resume' &&
      (yield* get(`physical/${Number((data.continues as { turn?: unknown } | undefined)?.turn)}`))
    ) {
      yield* set(`physical/${Number(data.turn)}`, true)
      yield* set(`range/${state.rangeCount++}`, { start: event.seq, end: null })
      state.active = true
      state.ended = false
    } else state.active = false
    return
  }
  const ownLane = state.lane !== null && (event.lane ?? 'main') === state.lane
  if (event.type === 'effect/intent' && typeof data.effectId === 'string' && (!ownLane || !state.active))
    yield* set(`foreign/${data.effectId}`, true)
  if (event.type === 'effect/intent' && ownLane && state.active && typeof data.effectId === 'string') {
    yield* set(`effect/${data.effectId}`, event.seq)
    if (['inference', 'side-call', 'compaction', 'media'].includes(String(data.kind))) {
      const ordinal = state.nextOrdinal++
      yield* set(`ordinal/${data.effectId}`, ordinal)
      yield* set(`pending/${data.effectId}`, true)
      state.pendingInferenceCount++
      yield* updatePublicTextHeap(data.effectId, { order: event.seq, ordinal })
    }
  }
  if (event.type === 'cost/ledger') {
    const row = event.data as CostLedger
    if (!row.adjustment && (row.purpose === 'title' || row.purpose === 'subagent')) {
      yield* settleInference(state, row.effectId)
      yield* updatePublicTextHeap(row.effectId)
      return
    }
    const owned = row.adjustment
      ? !!(yield* get(`account/originals/${row.adjustment.of}`))
      : ownLane && (yield* ownsCost(state, row))
    if (!owned) return
    const refinement = costTimingRefinement(event, row)
    if (!(yield* accountUsage(state.accounting, 'account', event.seq, event.lane ?? 'main', row))) return
    if (!row.adjustment) {
      const accounting = createUsageAccountingState()
      yield* accountUsage(accounting, `call-account/${event.seq}`, event.seq, event.lane ?? 'main', row)
      const intent = yield* get<number>(`effect/${row.effectId}`),
        ordinal = yield* get<number>(`ordinal/${row.effectId}`)
      const call: ObserverProjectionCall = {
        seq: event.seq,
        effectId: row.effectId,
        model: row.model,
        order: row.invocationSeq ?? intent ?? event.seq,
        orderKnown: row.invocationSeq !== undefined || intent !== undefined,
        ordinal: row.callOrdinal ?? ordinal ?? null,
        ...(row.timing ? { timing: structuredClone(row.timing) } : {}),
        accounting,
      }
      yield* set(`call/${event.seq}`, call)
      yield* set(`call-order/${projectionNumber(call.order)}/${projectionNumber(call.seq)}`, call.seq)
      state.callCount++
      yield* selectCall(call)
      yield* settleInference(state, row.effectId)
    } else {
      const call = yield* get<ObserverProjectionCall>(`call/${row.adjustment.of}`)
      if (call) {
        yield* accountUsage(call.accounting, `call-account/${call.seq}`, event.seq, event.lane ?? 'main', row)
        if (refinement) {
          call.timing = { ...call.timing, ...refinement }
          yield* selectCall(call)
        }
        yield* set(`call/${call.seq}`, call)
      }
    }
    if (state.ended) return yield* snapshot(state, event.seq)
    return
  }
  if (!ownLane || !state.active) return
  if (event.type === 'step/start') state.process.steps = (state.process.steps ?? 0) + 1
  if (event.type === 'x/core/compaction-end') state.process.compactions = (state.process.compactions ?? 0) + 1
  if (event.type === 'tool/call' && typeof data.toolUseId === 'string') {
    const category =
      state.rules.toolCategories.find(
        (entry) => entry.identity === data.definitionFingerprint && entry.version === 'sha256',
      )?.category ?? 'other'
    state.tools[category].calls++
    const previous = yield* get<PendingTool>(`tool/${data.toolUseId}`)
    if (previous) state.pendingToolCounts[previous.category]--
    state.pendingToolCounts[category]++
    yield* set(`tool/${data.toolUseId}`, { category, ts: event.ts })
  }
  if (event.type === 'tool/result' && typeof data.toolUseId === 'string') {
    const pending = yield* get<PendingTool>(`tool/${data.toolUseId}`)
    if (pending) {
      const counter = state.tools[pending.category]
      counter.errors = typeof data.isError === 'boolean' ? (counter.errors ?? 0) + Number(data.isError) : null
      const duration = Date.parse(event.ts) - Date.parse(pending.ts)
      counter.durationMs =
        counter.durationMs !== null && Number.isFinite(duration) && duration >= 0
          ? counter.durationMs + duration
          : null
      yield* set(`tool/${data.toolUseId}`, null)
      state.pendingToolCounts[pending.category]--
    }
  }
  if (event.type === 'turn/end') {
    state.endReason = [
      'completed',
      'parked',
      'aborted',
      'interrupted',
      'error',
      'budget',
      'blocked',
      'max_steps',
    ].includes(String(data.reason))
      ? (data.reason as ObserverUsageRecord['endReason'])
      : 'unknown'
    state.endedAt = event.ts
    const range = yield* get<Range>(`range/${state.rangeCount - 1}`)
    if (range) yield* set(`range/${state.rangeCount - 1}`, { ...range, end: event.seq })
    state.active = false
    state.ended = true
    return yield* snapshot(state, event.seq)
  }
}
