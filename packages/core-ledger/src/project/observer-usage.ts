import {
  type EventEnvelope,
  jcs,
  type ObserverCallView,
  type ObserverProjectionRules,
  type ObserverRebuildBinding,
  type ObserverRulesEvent,
  type ObserverUsageRecord,
  sha256Hex,
  TOKEN_BUCKETS,
  validateAgainst,
} from '@agnes/protocol'
import {
  ObserverRebuildBinding as RebuildSchema,
  ObserverUsageRecord as RecordSchema,
  ObserverRulesEvent as RulesEventSchema,
  ObserverProjectionRules as RulesSchema,
} from '@agnes/protocol/gen/session-v1'
import {
  type ObserverProjectionCall,
  observerProjectionCallView,
  observerTurnEvent,
} from './observer-turn.js'
import { runProjection } from './projection-state.js'
import { createUsageAccountingState, type UsageAccountingState } from './usage-accounting.js'

const categories = ['filesystem', 'shell', 'network', 'browser', 'delegation', 'mcp', 'other'] as const
const hash = (value: unknown) => sha256Hex(jcs(value))

export type ObserverTurnState = {
  version: 2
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
  pendingInferenceCount: number
  nextOrdinal: number
  rangeCount: number
  callCount: number
  lane: string | null
  startedAt: string | null
  endedAt: string | null
  endReason: ObserverUsageRecord['endReason']
  active: boolean
  ended: boolean
  accounting: UsageAccountingState
  tools: ObserverUsageRecord['tools']
  pendingToolCounts: Record<(typeof categories)[number], number>
  process: ObserverUsageRecord['process']
  /** The pure driver's serializable collections; runtime persists every entry separately. */
  entries: Record<string, unknown>
}
export type ObserverTurnHeader = Omit<ObserverTurnState, 'entries'>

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
    version: 2,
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
    pendingInferenceCount: 0,
    nextOrdinal: 0,
    rangeCount: 0,
    callCount: 0,
    entries: {},
    pendingToolCounts: Object.fromEntries(
      categories.map((key) => [key, 0]),
    ) as ObserverTurnState['pendingToolCounts'],
    lane: null,
    startedAt: null,
    endedAt: null,
    endReason: 'unknown',
    active: false,
    ended: false,
    accounting: createUsageAccountingState(),
    tools: Object.fromEntries(
      categories.map((category) => [category, { calls: 0, errors: 0, durationMs: 0 }]),
    ) as ObserverUsageRecord['tools'],
    process: { steps: 0, retries: null, compactions: null },
  }
}

/** Apply source in order through the same transition used by the indexed runtime. */
export function foldObserverTurn(state: ObserverTurnState, events: Iterable<Readonly<EventEnvelope>>) {
  requireDerivedLayout(state)
  const records: ObserverUsageRecord[] = []
  for (const event of events) {
    const record = runProjection(observerTurnEvent(state, event), state.entries)
    if (record) records.push(record)
  }
  return { state, records }
}
export function observerCallViews(state: Readonly<ObserverTurnState>): ObserverCallView[] {
  requireDerivedLayout(state)
  const calls = Object.entries(state.entries)
    .filter(([key, value]) => key.startsWith('call/') && value)
    .map(([, value]) => value as ObserverProjectionCall)
    .sort((a, b) => a.order - b.order)
  return calls.map(observerProjectionCallView)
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

function requireDerivedLayout(state: Readonly<ObserverTurnState>) {
  if (
    state.version !== 2 ||
    !state.entries ||
    typeof state.entries !== 'object' ||
    Array.isArray(state.entries)
  )
    throw Error('observerDerivedStateIncompatible')
}
