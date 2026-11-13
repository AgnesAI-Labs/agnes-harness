import {
  type CostLedger,
  type EventEnvelope,
  jcs,
  type ObserverCallView,
  type ObserverProjectionRules,
  type ObserverRebuildBinding,
  type ObserverRulesEvent,
  type ObserverUsageRecord,
  sha256Hex,
  type Timing,
  TOKEN_BUCKETS,
  validateAgainst,
} from '@agnes/protocol'
import {
  ObserverRebuildBinding as RebuildSchema,
  ObserverUsageRecord as RecordSchema,
  ObserverRulesEvent as RulesEventSchema,
  ObserverProjectionRules as RulesSchema,
} from '@agnes/protocol/gen/session-v1'
import { costTimingRefinement } from './call-timing.js'
import {
  createPublicTextIndex,
  indexedPublicTextTiming,
  type PublicTextIndex,
  publicTextTiming,
  setPublicTextCall,
} from './public-text-timing.js'
import {
  applyUsageAccounting,
  createUsageAccountingState,
  type UsageAccountingState,
  usageAccountingCost,
  usageAccountingView,
} from './usage-accounting.js'

const categories = ['filesystem', 'shell', 'network', 'browser', 'delegation', 'mcp', 'other'] as const
const hash = (value: unknown) => sha256Hex(jcs(value))

export type ObserverTurnState = {
  version: 1
  streamId: string
  turnStartSeq: number
  rules: ObserverProjectionRules
  rulesDigest: string
  lastSeq: number
  rulesSeenSeq: number | null
  boundary: { rulesDigest: string; effectiveAfterSeq: number; seq: number } | null
  binding: string | null
  identity: { streamId: string; rulesDigest: string; rulesEventSeq: number } | null
  identityConflict: boolean
  inferenceOrdinals: Record<string, number>
  pendingInferences: Record<string, true>
  pendingInferenceCount: number
  nextOrdinal: number
  timingIndex: PublicTextIndex
  callIndexes: Record<string, number>
  lane: string | null
  startedAt: string | null
  endedAt: string | null
  endReason: ObserverUsageRecord['endReason']
  physicalTurns: number[]
  invocationRanges: { start: number; end: number | null }[]
  active: boolean
  ended: boolean
  effects: Record<string, number>
  foreignEffects: Record<string, true>
  accounting: UsageAccountingState
  calls: {
    seq: number
    effectId: string
    model: string
    order: number
    orderKnown: boolean
    ordinal: number | null
    timing?: Timing
    accounting: UsageAccountingState
  }[]
  tools: ObserverUsageRecord['tools']
  pendingTools: Record<string, { category: (typeof categories)[number]; ts: string }>
  process: ObserverUsageRecord['process']
}

export type ObserverProjectionSeed = {
  rulesEvent: { seq: number; data: ObserverRulesEvent }
  rebuildBinding: { seq: number; data: ObserverRebuildBinding }
}

/** A pure per-turn state. The source adapter owns durable segmentation and indexes for many turns. */
export function createObserverTurnState(input: {
  streamId: string
  turnStartSeq: number
  rules: Readonly<ObserverProjectionRules>
  provenance?: ObserverProjectionSeed
}): ObserverTurnState {
  const rules = structuredClone(input.rules)
  if (
    !validateAgainst(RulesSchema, rules).ok ||
    rules.schemaVersion !== 1 ||
    [rules.accountingVersion, rules.classificationVersion, rules.timingVersion, rules.redactionVersion].some(
      (version) => version !== 'v1',
    )
  )
    throw new Error('projectionRulesUnavailable')
  const rulesDigest = hash(rules)
  const seed = input.provenance
  if (
    seed &&
    (!seed.rulesEvent ||
      !seed.rebuildBinding ||
      !validateAgainst(RulesEventSchema, seed.rulesEvent.data).ok ||
      !validateAgainst(RebuildSchema, seed.rebuildBinding.data).ok ||
      !Number.isSafeInteger(seed.rulesEvent.seq) ||
      seed.rulesEvent.seq < 1 ||
      !Number.isSafeInteger(seed.rebuildBinding.seq) ||
      seed.rebuildBinding.seq <= seed.rulesEvent.seq ||
      seed.rebuildBinding.seq <= seed.rebuildBinding.data.toSeq ||
      seed.rulesEvent.data.rulesDigest !== rulesDigest ||
      hash(seed.rulesEvent.data.rules) !== rulesDigest ||
      seed.rebuildBinding.data.rulesDigest !== rulesDigest ||
      seed.rebuildBinding.data.fromSeq > input.turnStartSeq ||
      seed.rebuildBinding.data.toSeq < input.turnStartSeq ||
      seed.rebuildBinding.data.fromSeq > seed.rebuildBinding.data.toSeq)
  )
    throw new Error('projectionRulesUnavailable')
  return {
    version: 1,
    streamId: input.streamId,
    turnStartSeq: input.turnStartSeq,
    rules,
    rulesDigest,
    lastSeq: 0,
    rulesSeenSeq: seed?.rulesEvent.seq ?? null,
    boundary: seed
      ? { rulesDigest, effectiveAfterSeq: seed.rebuildBinding.data.fromSeq - 1, seq: seed.rebuildBinding.seq }
      : null,
    binding: null,
    identity: null,
    identityConflict: false,
    inferenceOrdinals: {},
    pendingInferences: {},
    pendingInferenceCount: 0,
    nextOrdinal: 0,
    timingIndex: createPublicTextIndex(),
    callIndexes: {},
    lane: null,
    startedAt: null,
    endedAt: null,
    endReason: 'unknown',
    physicalTurns: [],
    invocationRanges: [],
    active: false,
    ended: false,
    effects: {},
    foreignEffects: {},
    accounting: createUsageAccountingState(),
    calls: [],
    tools: Object.fromEntries(
      categories.map((category) => [category, { calls: 0, errors: 0, durationMs: 0 }]),
    ) as ObserverUsageRecord['tools'],
    pendingTools: {},
    process: { steps: 0, retries: null, compactions: null },
  }
}

function ownsInvocation(state: ObserverTurnState, seq: number): boolean {
  let low = 0
  let high = state.invocationRanges.length
  while (low < high) {
    const middle = Math.floor((low + high) / 2)
    if ((state.invocationRanges[middle]?.start ?? Infinity) <= seq) low = middle + 1
    else high = middle
  }
  const range = state.invocationRanges[low - 1]
  return !!range && (range.end === null || seq < range.end)
}

function ownsCost(state: ObserverTurnState, row: CostLedger): boolean {
  if (Object.hasOwn(state.foreignEffects, row.effectId)) return false
  if (row.invocationSeq !== undefined && !ownsInvocation(state, row.invocationSeq)) return false
  if (row.sourceTurn !== undefined && !state.physicalTurns.includes(row.sourceTurn)) return false
  return (
    Object.hasOwn(state.effects, row.effectId) ||
    row.invocationSeq !== undefined ||
    row.sourceTurn !== undefined ||
    state.active
  )
}

function snapshot(state: ObserverTurnState, sourceCut: number): ObserverUsageRecord {
  if (
    !state.startedAt ||
    !state.endedAt ||
    state.binding !== state.rulesDigest ||
    state.rulesSeenSeq === null
  )
    throw new Error('projectionRulesUnavailable')
  const elapsed = Date.parse(state.endedAt) - Date.parse(state.startedAt)
  const cost = usageAccountingCost(state.accounting)
  const tokens = usageAccountingView(state.accounting).observedTokens
  if (state.pendingInferenceCount) {
    for (const key of TOKEN_BUCKETS) tokens[key] = { state: 'unknown', value: null }
    cost.credits = null
    cost.usdMicros = null
    cost.complete = false
    cost.creditsComplete = false
  }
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
    elapsedMs: Math.max(0, elapsed),
    endReason: state.endReason,
    complete: state.ended && state.endReason !== 'parked',
    tokens,
    cost,
    timing: indexedPublicTextTiming(state.timingIndex),
    tools: structuredClone(state.tools),
    process: { ...state.process },
  }
  for (const pending of Object.values(state.pendingTools)) {
    record.tools[pending.category].durationMs = null
    record.tools[pending.category].errors = null
  }
  if (!validateAgainst(RecordSchema, record).ok) throw new Error('observerRecordInvalid')
  observerRecordBytes(record)
  return record
}

function settleInference(state: ObserverTurnState, effectId: string): void {
  if (Object.hasOwn(state.pendingInferences, effectId)) {
    delete state.pendingInferences[effectId]
    state.pendingInferenceCount--
  }
}
function selectCall(state: ObserverTurnState, call: ObserverTurnState['calls'][number]): void {
  setPublicTextCall(state.timingIndex, call.effectId, {
    order: call.orderKnown ? call.order : 0,
    ordinal: call.ordinal,
    ...(call.orderKnown && call.timing ? { timing: call.timing } : {}),
  })
}

/** Apply one decoded page in source order, emitting each immutable revision boundary separately. */
export function foldObserverTurn(
  state: ObserverTurnState,
  events: Iterable<Readonly<EventEnvelope>>,
): { state: ObserverTurnState; records: ObserverUsageRecord[] } {
  if (state.version !== 1 || hash(state.rules) !== state.rulesDigest)
    throw new Error('projectionRulesUnavailable')
  const records: ObserverUsageRecord[] = []
  for (const event of events) {
    if (event.seq <= state.lastSeq) throw new Error('observerSourceOrder')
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
        if (hash(data.rules) !== state.rulesDigest) throw new Error('projectionConflict')
        state.rulesSeenSeq ??= event.seq
      }
      continue
    }
    if (event.type === 'x/observer/rules-boundary') {
      if (typeof data.rulesDigest === 'string' && typeof data.effectiveAfterSeq === 'number')
        state.boundary = {
          rulesDigest: data.rulesDigest,
          effectiveAfterSeq: data.effectiveAfterSeq,
          seq: event.seq,
        }
      continue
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
        throw new Error('projectionConflict')
      if (
        !state.boundary &&
        data.rulesDigest === state.rulesDigest &&
        data.rulesEventSeq === state.rulesSeenSeq
      )
        state.boundary = { rulesDigest: state.rulesDigest, effectiveAfterSeq: event.seq, seq: event.seq }
      continue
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
      continue
    }
    if (event.type === 'turn/start') {
      if (state.lane !== null && (event.lane ?? 'main') !== state.lane) continue
      const previous = state.invocationRanges.at(-1)
      if (previous && previous.end === null) previous.end = event.seq
      if (event.seq === state.turnStartSeq) {
        if (data.trigger === 'approval-resume') throw new Error('observerLogicalTurnRequired')
        if (state.identityConflict || (state.identity && state.identity.streamId !== state.streamId))
          throw new Error('projectionConflict')
        if (
          !state.boundary ||
          state.boundary.effectiveAfterSeq >= event.seq ||
          state.boundary.rulesDigest !== state.rulesDigest ||
          state.rulesSeenSeq === null
        )
          throw new Error('projectionRulesUnavailable')
        state.binding = state.boundary.rulesDigest
        state.startedAt = event.ts
        state.lane = event.lane ?? 'main'
        state.physicalTurns.push(Number(data.turn))
        state.invocationRanges.push({ start: event.seq, end: null })
        state.active = true
      } else if (
        data.trigger === 'approval-resume' &&
        state.physicalTurns.includes(Number((data.continues as { turn?: unknown } | undefined)?.turn))
      ) {
        state.physicalTurns.push(Number(data.turn))
        state.invocationRanges.push({ start: event.seq, end: null })
        state.active = true
        state.ended = false
      } else state.active = false
      continue
    }
    const ownLane = state.lane !== null && (event.lane ?? 'main') === state.lane
    if (event.type === 'effect/intent' && typeof data.effectId === 'string' && (!ownLane || !state.active))
      Object.defineProperty(state.foreignEffects, data.effectId, {
        value: true,
        enumerable: true,
        configurable: true,
        writable: true,
      })
    if (event.type === 'effect/intent' && ownLane && state.active && typeof data.effectId === 'string') {
      Object.defineProperty(state.effects, data.effectId, {
        value: event.seq,
        enumerable: true,
        configurable: true,
        writable: true,
      })
      if (['inference', 'side-call', 'compaction', 'media'].includes(String(data.kind))) {
        const ordinal = state.nextOrdinal++
        Object.defineProperty(state.inferenceOrdinals, data.effectId, {
          value: ordinal,
          enumerable: true,
          configurable: true,
          writable: true,
        })
        Object.defineProperty(state.pendingInferences, data.effectId, {
          value: true,
          enumerable: true,
          configurable: true,
          writable: true,
        })
        state.pendingInferenceCount++
        setPublicTextCall(state.timingIndex, data.effectId, { order: event.seq, ordinal })
      }
    }
    if (event.type === 'cost/ledger') {
      const row = event.data as CostLedger
      if (!row.adjustment && (row.purpose === 'title' || row.purpose === 'subagent')) {
        settleInference(state, row.effectId)
        setPublicTextCall(state.timingIndex, row.effectId)
        continue
      }
      const owned = row.adjustment
        ? Object.hasOwn(state.accounting.originals, String(row.adjustment.of))
        : ownLane && ownsCost(state, row)
      if (!owned) continue
      const refinement = costTimingRefinement(event, row)
      if (!applyUsageAccounting(state.accounting, event.seq, event.lane ?? 'main', row)) continue
      if (!row.adjustment) {
        const accounting = createUsageAccountingState()
        applyUsageAccounting(accounting, event.seq, event.lane ?? 'main', row)
        state.calls.push({
          seq: event.seq,
          effectId: row.effectId,
          model: row.model,
          order:
            row.invocationSeq ??
            (Object.hasOwn(state.effects, row.effectId) ? state.effects[row.effectId] : undefined) ??
            event.seq,
          orderKnown: row.invocationSeq !== undefined || Object.hasOwn(state.effects, row.effectId),
          ordinal:
            row.callOrdinal ??
            (Object.hasOwn(state.inferenceOrdinals, row.effectId)
              ? (state.inferenceOrdinals[row.effectId] ?? null)
              : null),
          ...(row.timing ? { timing: structuredClone(row.timing) } : {}),
          accounting,
        })
        state.callIndexes[String(event.seq)] = state.calls.length - 1
        const call = state.calls[state.calls.length - 1]
        if (call) selectCall(state, call)
        settleInference(state, row.effectId)
      } else {
        const index = state.callIndexes[String(row.adjustment.of)]
        const call = index === undefined ? undefined : state.calls[index]
        if (call) {
          applyUsageAccounting(call.accounting, event.seq, event.lane ?? 'main', row)
          if (refinement) {
            call.timing = { ...call.timing, ...refinement }
            selectCall(state, call)
          }
        }
      }
      if (state.ended) records.push(snapshot(state, event.seq))
      continue
    }
    if (!ownLane || !state.active) continue
    if (event.type === 'step/start') state.process.steps = (state.process.steps ?? 0) + 1
    if (event.type === 'x/core/compaction-end')
      state.process.compactions = (state.process.compactions ?? 0) + 1
    if (event.type === 'tool/call' && typeof data.toolUseId === 'string') {
      // Definition fingerprints are immutable registration evidence; names and plugin labels are not.
      const category =
        state.rules.toolCategories.find(
          (entry) => entry.identity === data.definitionFingerprint && entry.version === 'sha256',
        )?.category ?? 'other'
      state.tools[category].calls++
      Object.defineProperty(state.pendingTools, data.toolUseId, {
        value: { category, ts: event.ts },
        enumerable: true,
        configurable: true,
        writable: true,
      })
    }
    if (event.type === 'tool/result' && typeof data.toolUseId === 'string') {
      const pending = Object.hasOwn(state.pendingTools, data.toolUseId)
        ? state.pendingTools[data.toolUseId]
        : undefined
      if (pending) {
        const counter = state.tools[pending.category]
        counter.errors =
          typeof data.isError === 'boolean' ? (counter.errors ?? 0) + Number(data.isError) : null
        const duration = Date.parse(event.ts) - Date.parse(pending.ts)
        counter.durationMs =
          counter.durationMs !== null && Number.isFinite(duration) && duration >= 0
            ? counter.durationMs + duration
            : null
        delete state.pendingTools[data.toolUseId]
      }
    }
    if (event.type === 'turn/end') {
      const reason = data.reason
      state.endReason = [
        'completed',
        'parked',
        'aborted',
        'interrupted',
        'error',
        'budget',
        'blocked',
        'max_steps',
      ].includes(String(reason))
        ? (reason as ObserverUsageRecord['endReason'])
        : 'unknown'
      state.endedAt = event.ts
      const range = state.invocationRanges.at(-1)
      if (range) range.end = event.seq
      state.active = false
      state.ended = true
      records.push(snapshot(state, event.seq))
    }
  }
  return { state, records }
}

export function observerCallViews(state: Readonly<ObserverTurnState>): ObserverCallView[] {
  return [...state.calls]
    .sort((a, b) => a.order - b.order)
    .map((call) => ({
      effectId: call.effectId,
      seq: call.seq,
      ordinal: call.ordinal,
      model: call.model,
      tokens: usageAccountingView(call.accounting).observedTokens,
      cost: usageAccountingCost(call.accounting),
      timing: publicTextTiming([
        {
          order: call.orderKnown ? call.order : 0,
          ordinal: call.orderKnown ? call.ordinal : null,
          ...(call.orderKnown && call.timing ? { timing: call.timing } : {}),
        },
      ]),
    }))
}

export function projectObserverTurn(input: {
  streamId: string
  turnStartSeq: number
  sourceCut: number
  events: Iterable<Readonly<EventEnvelope>>
  rules: Readonly<ObserverProjectionRules>
}): ObserverUsageRecord {
  const state = createObserverTurnState(input)
  let record: ObserverUsageRecord | undefined
  let page: Readonly<EventEnvelope>[] = []
  const consume = () => {
    const result = foldObserverTurn(state, page)
    record = result.records.at(-1) ?? record
    page = []
  }
  for (const event of input.events) {
    if (event.seq > input.sourceCut) break
    page.push(event)
    if (page.length === 64) consume()
  }
  if (page.length) consume()
  if (!record || record.sourceCut !== input.sourceCut) throw new Error('observerRevisionBoundaryRequired')
  return record
}

const pick = (value: unknown, keys: readonly string[]): unknown => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  const source = value as Record<string, unknown>
  return Object.fromEntries(keys.filter((key) => Object.hasOwn(source, key)).map((key) => [key, source[key]]))
}

/** Discard unknown wire keys, then reject the whole record for any invalid known value. */
export function normalizeObserverUsageRecord(value: unknown): ObserverUsageRecord {
  const record = pick(value, [
    'schemaVersion',
    'streamId',
    'turnId',
    'sourceCut',
    'revision',
    'recordId',
    'rulesDigest',
    'policyVersion',
    'startedAt',
    'endedAt',
    'elapsedMs',
    'endReason',
    'complete',
    'tokens',
    'cost',
    'timing',
    'tools',
    'process',
  ]) as Record<string, unknown>
  if (!record || typeof record !== 'object' || Array.isArray(record)) throw new Error('observerRecordInvalid')
  const tokens = pick(record.tokens, TOKEN_BUCKETS)
  if (tokens && typeof tokens === 'object' && !Array.isArray(tokens))
    record.tokens = Object.fromEntries(
      Object.entries(tokens).map(([key, bucket]) => [key, pick(bucket, ['value', 'state', 'rule'])]),
    )
  record.cost = pick(record.cost, [
    'usdMicros',
    'credits',
    'unit',
    'source',
    'creditSource',
    'complete',
    'creditsComplete',
    'creditsPerUsd',
  ])
  record.timing = pick(record.timing, ['firstPublicTextMs', 'callOrdinal', 'measurement', 'observation'])
  record.process = pick(record.process, ['steps', 'retries', 'compactions'])
  const tools = pick(record.tools, categories)
  if (tools && typeof tools === 'object' && !Array.isArray(tools))
    record.tools = Object.fromEntries(
      Object.entries(tools).map(([key, counter]) => [key, pick(counter, ['calls', 'errors', 'durationMs'])]),
    )
  if (!validateAgainst(RecordSchema, record).ok) throw new Error('observerRecordInvalid')
  return record as ObserverUsageRecord
}

/** The LF is part of the retained record and its digest. No mutable clock, prices or catalogues. */
export function observerRecordBytes(record: Readonly<ObserverUsageRecord>): Uint8Array {
  const text = jcs(normalizeObserverUsageRecord(record), 16 * 1024 - 1) + '\n'
  return new TextEncoder().encode(text)
}
export function observerRecordDigest(record: Readonly<ObserverUsageRecord>): string {
  return sha256Hex(new TextDecoder().decode(observerRecordBytes(record)))
}

export type { UsageAccountingState } from './usage-accounting.js'
export {
  applyUsageAccounting,
  createUsageAccountingState,
  usageAccountingCost,
  usageAccountingView,
} from './usage-accounting.js'

/** A retained identity is immutable across retries and reconstruction. */
export function assertObserverRecordReplay(
  record: Readonly<ObserverUsageRecord>,
  existing: Readonly<{ recordId: string; recordDigest: string }>,
): void {
  if (record.recordId !== existing.recordId || observerRecordDigest(record) !== existing.recordDigest)
    throw new Error('projectionConflict')
}
