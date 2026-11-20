import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import type { EventEnvelope, ObserverProjectionRules, ObserverUsageRecord } from '@agnes/protocol'
import { describe, expect, it } from 'vitest'
import * as projection from '../src/index.js'
import { TurnProjection } from '../src/project/turns.js'

const project = projection.projectObserverTurn
const rules: ObserverProjectionRules = {
  rulesVersion: 'v1',
  schemaVersion: 1,
  canonicalizationVersion: 'jcs-utf8-lf-v1',
  accountingVersion: 'v1',
  classificationVersion: 'v1',
  timingVersion: 'v1',
  redactionVersion: 'v1',
  toolCategories: [{ identity: 'builtin:read', version: '1', category: 'filesystem' }],
}
const rulesDigest = sha256Hex(canonicalJson(rules))
const event = (seq: number, type: string, data: unknown, lane = 'main'): EventEnvelope =>
  ({
    seq,
    type,
    data,
    lane,
    id: `e${seq}`,
    ts: `2026-11-01T00:00:${String(seq).padStart(2, '0')}.000Z`,
    actor: { id: 'synthetic', org: 'local', role: 'owner', deptPath: [], attrs: {} },
    origin: 'system',
    trust: 'trusted',
    v: 1,
  }) as EventEnvelope
const prefix = () => [
  event(1, 'x/observer/rules', { rules, rulesDigest }),
  event(2, 'x/observer/identity', { streamId: 'synthetic-stream', rulesDigest, rulesEventSeq: 1 }),
  event(3, 'x/observer/rules-boundary', { rulesDigest, effectiveAfterSeq: 3 }),
  event(4, 'turn/start', { turn: 1, trigger: 'user' }),
]
const reported = Object.fromEntries(
  ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning'].map((key) => [key, { state: 'reported' }]),
)
const cost = (effectId: string, extra: Record<string, unknown> = {}) => ({
  purpose: 'inference',
  effectId,
  model: 'synthetic-model',
  tokens: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
  tokenObservation: reported,
  credits: 1,
  creditSource: 'gateway',
  billing: { usdMicros: 100, source: 'gateway', subscription: false },
  ...extra,
})
const input = (events: EventEnvelope[], sourceCut = events.at(-1)!.seq) => ({
  streamId: 'synthetic-stream',
  turnStartSeq: 4,
  sourceCut,
  events,
  rules,
})

describe('canonical Observer turn usage', () => {
  it('distinguishes reported zero from missing provenance and deduplicates effects', () => {
    const events = [
      ...prefix(),
      event(5, 'cost/ledger', cost('a')),
      event(6, 'cost/ledger', cost('a')),
      event(7, 'turn/end', { turn: 1, reason: 'completed' }),
    ]
    const record = project(input(events))
    expect(record.tokens.cacheRead.value).toBe(0)
    expect(record.tokens.input.value).toBe(10)
    expect(record.cost.credits).toBe(1)
    const legacy = project(
      input([
        ...events.slice(0, 4),
        event(5, 'cost/ledger', cost('a', { tokenObservation: undefined })),
        events[6]!,
      ]),
    )
    expect(legacy.tokens.cacheRead.value).toBeNull()
    expect(legacy.cost.usdMicros).toBe(100)
    const partial = project(
      input([
        ...events.slice(0, 5),
        event(6, 'cost/ledger', cost('b', { tokenObservation: undefined })),
        events[6]!,
      ]),
    )
    expect(partial.tokens.cacheRead.value).toBeNull()
    expect(partial.cost.credits).toBe(2)
  })

  it('keeps approval resumes in the original logical turn and does not substitute later text timing', () => {
    const events = [
      ...prefix(),
      event(
        5,
        'cost/ledger',
        cost('first', { invocationSeq: 5, callOrdinal: 0, timing: { publicText: 'present' } }),
      ),
      event(6, 'turn/end', { turn: 1, reason: 'parked' }),
      event(7, 'turn/start', { turn: 2, trigger: 'approval-resume', continues: { turn: 1, step: 1 } }),
      event(
        8,
        'cost/ledger',
        cost('second', {
          invocationSeq: 8,
          callOrdinal: 1,
          timing: { publicText: 'present', firstPublicTextMs: 25 },
        }),
      ),
      event(9, 'turn/end', { turn: 2, reason: 'completed' }),
    ]
    expect(project(input(events, 6)).complete).toBe(false)
    const record = project(input(events))
    expect(record.timing.firstPublicTextMs).toBeNull()
    expect(record.timing.callOrdinal).toBe(0)
    expect(record.cost.credits).toBe(2)
    expect(record.turnId).toBe(sha256Hex('["synthetic-stream",4]'))
    expect(record.recordId).toBe(sha256Hex('["synthetic-stream",4,9,1]'))
    expect(record.revision).toBe(9)
    expect(record.rulesDigest).toBe(rulesDigest)
  })

  it('attributes adjustments only to their originals and excludes background and inherited spend', () => {
    const events = [
      ...prefix(),
      event(5, 'cost/ledger', cost('own')),
      event(6, 'cost/ledger', cost('background', { credits: 8 }), 'background'),
      event(7, 'cost/ledger', cost('adjust-other', { adjustment: { of: 6, delta: 5, reason: 'settled' } })),
      event(8, 'turn/end', { turn: 1, reason: 'completed' }),
      event(
        9,
        'cost/ledger',
        cost('adjust-own', { adjustment: { of: 5, delta: 2, usdMicrosDelta: 20, reason: 'settled' } }),
      ),
    ]
    expect(project(input(events)).cost).toMatchObject({ credits: 3, usdMicros: 120 })
    expect(project(input(events)).tokens.input.value).toBe(10)
    const withTitle = [
      ...events,
      event(10, 'cost/ledger', cost('title', { purpose: 'title', sourceTurn: 1, credits: 8 })),
      event(
        11,
        'cost/ledger',
        cost('adjust-own-later', { adjustment: { of: 5, delta: 0, reason: 'settled' } }),
      ),
    ]
    expect(project(input(withTitle)).cost.credits).toBe(3)
    const interleaved = [
      ...prefix(),
      event(5, 'turn/start', { turn: 2, trigger: 'job' }, 'background'),
      event(6, 'cost/ledger', cost('own')),
      event(7, 'cost/ledger', cost('background'), 'background'),
      event(8, 'turn/end', { reason: 'completed' }),
    ]
    expect(project(input(interleaved)).cost.credits).toBe(1)
    const delayed = [
      ...prefix(),
      event(5, 'effect/intent', { effectId: 'old', kind: 'inference' }),
      event(6, 'turn/end', { turn: 1, reason: 'completed' }),
      event(7, 'turn/start', { turn: 2, trigger: 'prompt' }),
      event(8, 'effect/intent', { effectId: 'new', kind: 'inference' }),
      event(9, 'cost/ledger', cost('old', { invocationSeq: 5 })),
      event(10, 'cost/ledger', cost('new', { invocationSeq: 8 })),
      event(11, 'turn/end', { turn: 2, reason: 'completed' }),
    ]
    const oldTurn = (sourceCut: number) => project(input(delayed, sourceCut))
    const newTurn = (sourceCut: number) => project({ ...input(delayed, sourceCut), turnStartSeq: 7 })
    const live = new TurnProjection()
    for (const source of delayed) live.apply(source)
    expect(oldTurn(9).cost.credits).toBe(1)
    expect(newTurn(11).cost.credits).toBe(1)
    delayed[8] = event(9, 'cost/ledger', cost('old'))
    expect(newTurn(11).cost.credits).toBe(1)
    delayed[8] = event(9, 'cost/ledger', cost('old', { invocationSeq: 5 }))
    expect(live.turns.map((turn) => turn.usage.credits?.amount)).toEqual([1, 1])
    delayed.push(
      event(12, 'cost/ledger', cost('old-adjust', { adjustment: { of: 9, delta: 0.5, reason: 'settled' } })),
      event(
        13,
        'cost/ledger',
        cost('new-adjust', { adjustment: { of: 10, delta: 0.25, reason: 'settled' } }),
      ),
    )
    for (const source of delayed.slice(-2)) live.apply(source)
    expect(oldTurn(12).cost.credits).toBe(1.5)
    expect(newTurn(13).cost.credits).toBe(1.25)
    expect(live.turns.map((turn) => turn.usage.credits?.amount)).toEqual([1.5, 1.25])
  })

  it('keeps unknown charges unknown and preserves real gateway zero', () => {
    const events = [
      ...prefix(),
      event(5, 'cost/ledger', cost('a', { credits: undefined, billing: undefined })),
      event(6, 'turn/end', { turn: 1, reason: 'completed' }),
    ]
    expect(project(input(events)).cost).toMatchObject({ credits: null, usdMicros: null, complete: false })
    events[4] = event(
      5,
      'cost/ledger',
      cost('a', {
        tokenObservation: undefined,
        credits: 0,
        billing: { usdMicros: 0, source: 'gateway', subscription: false },
      }),
    )
    expect(project(input(events)).cost).toMatchObject({ credits: 0, usdMicros: 0, complete: true })
    events[4] = event(5, 'cost/ledger', cost('a', { creditsPerUsd: 100 }))
    expect(project(input(events)).cost.creditsPerUsd).toBe(100)
    const pending = [
      ...prefix(),
      event(5, 'effect/intent', { effectId: 'pending', kind: 'inference' }),
      event(6, 'cost/ledger', cost('settled')),
      event(7, 'turn/end', { reason: 'completed' }),
    ]
    expect(project(input(pending)).cost).toMatchObject({ credits: null, usdMicros: null, complete: false })
  })

  it('exports a local estimate from unproven tokens as unknown while the local view keeps it', () => {
    const estimated = (extra: Record<string, unknown> = {}) =>
      cost('a', {
        credits: 2,
        creditSource: 'estimated',
        billing: { usdMicros: 200, source: 'estimated', subscription: false },
        ...extra,
      })
    const events = [
      ...prefix(),
      event(5, 'cost/ledger', estimated({ tokenObservation: undefined })),
      event(6, 'turn/end', { turn: 1, reason: 'completed' }),
    ]
    expect(project(input(events)).cost).toMatchObject({
      credits: null,
      usdMicros: null,
      complete: false,
      creditsComplete: false,
    })
    const live = new TurnProjection()
    for (const source of events) live.apply(source)
    expect(live.turns[0]?.usage).toMatchObject({
      credits: { amount: 2, source: 'estimated', complete: true },
      cost: { usdMicros: 200, source: 'estimated' },
      billingComplete: true,
    })
    const unknown = { state: 'unknown' }
    events[4] = event(5, 'cost/ledger', estimated({ tokenObservation: { ...reported, cacheRead: unknown } }))
    expect(project(input(events)).cost).toMatchObject({ credits: null, usdMicros: null })
    events[4] = event(5, 'cost/ledger', estimated())
    expect(project(input(events)).cost).toMatchObject({
      credits: 2,
      usdMicros: 200,
      complete: true,
      source: 'estimated',
      creditSource: 'estimated',
    })
  })

  it('requires the original rules and refuses unsupported implementations', () => {
    const events = [...prefix(), event(5, 'turn/end', { turn: 1, reason: 'completed' })]
    expect(() => project(input(events.slice(1)))).toThrow('projectionRulesUnavailable')
    expect(() => project({ ...input(events), rules: { ...rules, accountingVersion: 'future' } })).toThrow(
      'projectionRulesUnavailable',
    )
  })

  it('seeds only verified committed rules and a closed later local rebuild binding', () => {
    const api = projection
    const history = [
      event(1, 'turn/start', { turn: 1, trigger: 'prompt' }),
      event(2, 'cost/ledger', cost('old', { tokenObservation: undefined })),
      event(3, 'turn/end', { reason: 'completed' }),
    ]
    const provenance = {
      rulesEvent: { seq: 4, data: { rules, rulesDigest } },
      rebuildBinding: { seq: 5, data: { rulesDigest, fromSeq: 1, toSeq: 3 } },
    }
    const begin = (seed: unknown) =>
      api.createObserverTurnState({
        streamId: 'synthetic-stream',
        turnStartSeq: 1,
        rules,
        provenance: seed as projection.ObserverProjectionSeed,
      })
    const record = api.foldObserverTurn(begin(provenance), history).records[0]
    if (!record) throw new Error('expected rebuilt revision')
    expect(record.sourceCut).toBe(3)
    expect(record.tokens.cacheRead.value).toBeNull()
    expect(record).not.toHaveProperty('eligible')
    expect(() => begin({ ...provenance, rulesEvent: undefined })).toThrow('projectionRulesUnavailable')
    expect(() =>
      begin({
        ...provenance,
        rebuildBinding: { seq: 5, data: { rulesDigest: '0'.repeat(64), fromSeq: 1, toSeq: 3 } },
      }),
    ).toThrow('projectionRulesUnavailable')
    expect(() =>
      begin({ ...provenance, rebuildBinding: { seq: 2, data: { rulesDigest, fromSeq: 1, toSeq: 3 } } }),
    ).toThrow('projectionRulesUnavailable')
  })

  it('drops unknown wire keys and refuses invalid known values before canonical encoding', () => {
    const api = projection
    const record = project(
      input([...prefix(), event(5, 'cost/ledger', cost('a')), event(6, 'turn/end', { reason: 'completed' })]),
    )
    const extra = {
      ...record,
      secret: 'never-export',
      tokens: { ...record.tokens, input: { ...record.tokens.input, private: 'never-export' } },
    }
    expect(new TextDecoder().decode(api.observerRecordBytes(extra))).not.toContain('never-export')
    expect(() =>
      api.observerRecordBytes({
        ...record,
        tokens: { ...record.tokens, input: { value: -1, state: 'reported' } },
      }),
    ).toThrow('observerRecordInvalid')
  })

  it('selects and refines public-text timing only from owned validated invocation facts', () => {
    const events = [
      ...prefix(),
      event(5, 'effect/intent', { effectId: 'tool-only', kind: 'inference' }),
      event(6, 'effect/intent', { effectId: 'later', kind: 'inference' }),
      event(7, 'cost/ledger', cost('later', { timing: { publicText: 'present', firstPublicTextMs: 40 } })),
      event(8, 'cost/ledger', cost('tool-only', { timing: { publicText: 'absent' } })),
      event(9, 'turn/end', { reason: 'completed' }),
    ]
    expect(project(input(events)).timing).toMatchObject({
      firstPublicTextMs: 40,
      callOrdinal: 1,
      observation: 'observed',
    })
    const live = new TurnProjection()
    for (const source of events) {
      live.apply(source)
      if (source.seq === 7)
        expect(live.turns[0]?.usage.publicTextTiming).toMatchObject({
          firstPublicTextMs: null,
          observation: 'unknown',
        })
    }
    expect(live.turns[0]?.usage.publicTextTiming).toEqual(project(input(events)).timing)
    const legacy = event(
      10,
      'cost/ledger',
      cost('legacy', {
        sourceTurn: 1,
        callOrdinal: 0,
        timing: { publicText: 'present', firstPublicTextMs: 2 },
      }),
    )
    const folded = projection.foldObserverTurn(
      projection.createObserverTurnState({ streamId: 'synthetic-stream', turnStartSeq: 4, rules }),
      [...events, legacy],
    )
    expect(folded.records.at(-1)?.timing).toMatchObject({
      firstPublicTextMs: null,
      callOrdinal: null,
      observation: 'unknown',
    })
    expect(
      projection.observerCallViews(folded.state).find((call) => call.effectId === 'legacy')?.timing,
    ).toMatchObject({
      firstPublicTextMs: null,
      callOrdinal: null,
      observation: 'unknown',
    })
    const tiedUnknown = event(10, 'cost/ledger', cost('tied-unknown', { invocationSeq: 6, callOrdinal: 1 }))
    expect(project(input([...events, tiedUnknown])).timing.observation).toBe('unknown')
    events[7] = event(
      8,
      'cost/ledger',
      cost('tool-only', {
        timing: { publicText: 'present', firstPublicTextMs: 5 },
      }),
    )
    const earlierText = new TurnProjection()
    for (const source of events) earlierText.apply(source)
    expect(earlierText.turns[0]?.usage.publicTextTiming).toEqual(project(input(events)).timing)
    expect(earlierText.turns[0]?.usage.publicTextTiming).toMatchObject({
      firstPublicTextMs: 5,
      callOrdinal: 0,
      observation: 'observed',
    })
    events[7] = event(8, 'cost/ledger', cost('tool-only'))
    expect(project(input(events)).timing).toMatchObject({
      firstPublicTextMs: null,
      callOrdinal: null,
      observation: 'unknown',
    })
    {
      const events = [
        ...prefix(),
        event(5, 'effect/intent', { effectId: 'earlier', kind: 'inference' }),
        event(6, 'cost/ledger', cost('earlier', { timing: { publicText: 'unknown' } })),
        event(7, 'turn/end', { reason: 'parked' }),
        event(8, 'turn/start', { turn: 2, trigger: 'approval-resume', continues: { turn: 1, step: 1 } }),
        event(9, 'effect/intent', { effectId: 'later', kind: 'inference' }),
        event(10, 'cost/ledger', cost('later', { timing: { publicText: 'present', firstPublicTextMs: 40 } })),
        event(11, 'turn/end', { reason: 'completed' }),
      ]
      const refine = (seq: number, effectId: string, timing: unknown) =>
        event(
          seq,
          'cost/ledger',
          cost(effectId, {
            adjustment: { of: 6, delta: 0, reason: 'timing observed' },
            invocationSeq: 99,
            callOrdinal: 99,
            timing,
          }),
        )
      const live = new TurnProjection()
      for (const source of events) live.apply(source)
      expect(live.turns[0]?.usage.publicTextTiming?.observation).toBe('unknown')
      for (const [seq, presence, ms, ordinal] of [
        [12, 'absent', 40, 1],
        [13, 'present', 42, 0],
      ] as const) {
        const adjustment = refine(
          seq,
          `refine-${presence}`,
          presence === 'absent' ? { publicText: presence } : { publicText: presence, firstPublicTextMs: ms },
        )
        events.push(adjustment)
        expect(live.apply(adjustment).changed).toContain('turn:1')
        const cold = new TurnProjection()
        for (const source of events) cold.apply(source)
        const record = project(input(events))
        expect(record.timing).toMatchObject({
          firstPublicTextMs: ms,
          callOrdinal: ordinal,
          observation: 'observed',
        })
        expect(live.turns[0]?.usage.publicTextTiming).toEqual(record.timing)
        expect(cold.turns[0]?.usage.publicTextTiming).toEqual(record.timing)
        expect(record.cost.credits).toBe(2)
        expect(live.turns[0]?.usage.credits?.amount).toBe(2)
        expect(live.turns[0]?.usage.calls[0]?.invocationSeq).toBe(5)
      }
      const direct = [
        ...events.slice(0, 11),
        refine(12, 'direct-present', { publicText: 'present', firstPublicTextMs: 42 }),
      ]
      const directCold = new TurnProjection()
      for (const source of direct) directCold.apply(source)
      expect(directCold.turns[0]?.usage.publicTextTiming).toEqual(project(input(direct)).timing)
      expect(directCold.turns[0]?.usage.publicTextTiming).toMatchObject({
        firstPublicTextMs: 42,
        callOrdinal: 0,
        observation: 'observed',
      })
      const duplicate = refine(14, 'refine-present', { publicText: 'present', firstPublicTextMs: 1 })
      expect(() => project(input([...events, duplicate]))).toThrow('observerRevisionBoundaryRequired')
      expect(live.apply(duplicate).changed.size).toBe(0)
      const unowned = event(14, 'x/observer/timing-finalized', {
        effectId: 'earlier',
        timing: { publicText: 'present', firstPublicTextMs: 1 },
      })
      expect(() => project(input([...events, unowned]))).toThrow('observerRevisionBoundaryRequired')
      expect(live.apply(unowned).changed.size).toBe(0)
      for (const invalid of [
        {
          ...refine(14, 'untrusted', { publicText: 'present', firstPublicTextMs: 1 }),
          trust: 'untrusted' as const,
        },
        {
          ...refine(14, 'principal', { publicText: 'present', firstPublicTextMs: 1 }),
          origin: 'principal' as const,
        },
        refine(14, 'negative', { publicText: 'present', firstPublicTextMs: -1 }),
        refine(14, 'unknown-key', { publicText: 'present', privateLabel: 'discard-me' }),
      ]) {
        expect(() => project(input([...events, invalid]))).toThrow('observerTimingInvalid')
        const cold = new TurnProjection()
        for (const source of events) cold.apply(source)
        expect(() => cold.apply(invalid)).toThrow('observerTimingInvalid')
      }
    }
  })

  it('ignores inherited parent identity and spend when projecting a child own turn', () => {
    const events = [
      event(1, 'x/observer/identity', { streamId: 'parent-stream', rulesDigest, rulesEventSeq: 0 }),
      event(2, 'cost/ledger', cost('parent', { credits: 10 })),
      event(3, 'session/start', { parent: { key: 'parent', boundarySeq: 2 } }),
      event(4, 'x/observer/rules', { rules, rulesDigest }),
      event(5, 'x/observer/identity', { streamId: 'synthetic-stream', rulesDigest, rulesEventSeq: 4 }),
      event(6, 'turn/start', { turn: 1, trigger: 'prompt' }),
      event(7, 'cost/ledger', cost('child')),
      event(8, 'turn/end', { reason: 'completed' }),
    ]
    expect(project({ ...input(events), turnStartSeq: 6 }).cost.credits).toBe(1)
  })

  it('retains original rules on late revisions and refuses a conflicting replay digest', () => {
    const api = projection
    const nextRules = { ...rules, rulesVersion: 'v2', toolCategories: [] }
    const nextDigest = sha256Hex(canonicalJson(nextRules))
    const events = [
      ...prefix(),
      event(5, 'cost/ledger', cost('a')),
      event(6, 'turn/end', { reason: 'completed' }),
      event(7, 'x/observer/rules', { rules: nextRules, rulesDigest: nextDigest }),
      event(8, 'x/observer/rules-boundary', { rulesDigest: nextDigest, effectiveAfterSeq: 8 }),
      event(9, 'cost/ledger', cost('adjust', { adjustment: { of: 5, delta: 1, reason: 'settled' } })),
    ]
    const record = project(input(events))
    expect(record.rulesDigest).toBe(rulesDigest)
    expect(() => project({ ...input(events), rules: nextRules })).toThrow('projectionRulesUnavailable')
    expect(() =>
      api.assertObserverRecordReplay(record, { recordId: record.recordId, recordDigest: '0'.repeat(64) }),
    ).toThrow('projectionConflict')
    expect(() =>
      api.assertObserverRecordReplay(record, {
        recordId: record.recordId,
        recordDigest: api.observerRecordDigest(record),
      }),
    ).not.toThrow()
  })

  it('serializes incremental state and emits every revision boundary at page boundaries', () => {
    const api = projection
    const events = [
      ...prefix(),
      event(5, 'cost/ledger', cost('a')),
      event(6, 'turn/end', { turn: 1, reason: 'completed' }),
      event(7, 'cost/ledger', cost('adjust', { adjustment: { of: 5, delta: 1, reason: 'settled' } })),
    ]
    let state = api.createObserverTurnState({ streamId: 'synthetic-stream', turnStartSeq: 4, rules })
    const records: ObserverUsageRecord[] = []
    for (const page of [events.slice(0, 5), events.slice(5)]) {
      const folded = api.foldObserverTurn(JSON.parse(JSON.stringify(state)), page)
      state = folded.state
      records.push(...folded.records)
    }
    const incompatible = { ...state, version: 1, entries: undefined } as unknown as typeof state
    expect(() => api.foldObserverTurn(incompatible, [])).toThrow('observerDerivedStateIncompatible')
    expect(() => api.observerCallViews(incompatible)).toThrow('observerDerivedStateIncompatible')
    expect(records.map((record) => record.revision)).toEqual([6, 7])
    expect(records[1]).toEqual(project(input(events)))
    const first = records[0]
    if (!first) throw new Error('expected first revision')
    const bytes = api.observerRecordBytes(first)
    expect(new TextDecoder().decode(bytes)).toBe(canonicalJson(first) + '\n')
    expect(api.observerRecordDigest(first)).toBe(sha256Hex(canonicalJson(first) + '\n'))
  })
  it('persists every revision atomically through an injected index and preserves exact pure bytes', async () => {
    let rows = new Map<string, unknown>()
    let fail = false
    const index = {
      async get<T>(key: string): Promise<T | undefined> {
        return structuredClone(rows.get(key)) as T | undefined
      },
      async set(key: string, value: unknown) {
        if (fail && key.endsWith('/header')) throw Error('disk refused')
        rows.set(key, structuredClone(value))
      },
      async next<T>(prefix: string, after = prefix): Promise<[string, T] | undefined> {
        const key = [...rows.keys()]
          .sort()
          .find((key) => key.startsWith(prefix) && key > after && rows.get(key) !== null)
        return key ? [key, structuredClone(rows.get(key)) as T] : undefined
      },
      async floor<T>(prefix: string, at: string): Promise<[string, T] | undefined> {
        const key = [...rows.keys()]
          .sort()
          .reverse()
          .find((key) => key.startsWith(prefix) && key <= at && rows.get(key) !== null)
        return key ? [key, structuredClone(rows.get(key)) as T] : undefined
      },
      async transaction<T>(work: () => Promise<T>): Promise<T> {
        const previous = structuredClone(rows)
        try {
          return await work()
        } catch (error) {
          rows = previous
          throw error
        }
      },
    }
    const events = [
      ...prefix(),
      event(5, 'cost/ledger', cost('a')),
      event(6, 'turn/end', { turn: 1, reason: 'completed' }),
      event(7, 'cost/ledger', cost('adjust', { adjustment: { of: 5, delta: 1, reason: 'settled' } })),
    ]
    const open = () =>
      projection.openObserverTurnProjection({ streamId: 'synthetic-stream', turnStartSeq: 4, rules }, index)
    const owner = await open()
    await owner.fold(events.slice(0, 5))
    fail = true
    await expect(owner.fold(events.slice(5, 6))).rejects.toThrow('disk refused')
    fail = false
    const reopened = await open()
    const result = await reopened.fold(events.slice(5))
    expect(result.map((record) => record.sourceCut)).toEqual([6, 7])
    expect(result.map((record) => record.cost.credits)).toEqual([1, 2])
    for (const record of result)
      expect(projection.observerRecordBytes(record)).toEqual(
        projection.observerRecordBytes(project(input(events, record.sourceCut))),
      )
    expect((await reopened.calls()).map((call) => call.cost.credits)).toEqual([2])
    expect(await reopened.fold(events)).toEqual([])
    const sessionOwner = projection.openObserverSessionProjection('session', index)
    const scoped = [...events]
    scoped[2] = event(3, 'x/observer/local-admission', {
      schemaVersion: 1,
      rulesEventSeq: 1,
      identitySeq: 2,
      rulesDigest,
    })
    await sessionOwner.fold(scoped)
    const first = await sessionOwner.nextRecord()
    const second = await sessionOwner.nextRecord(first!.key)
    expect([first!.record.sourceCut, second!.record.sourceCut]).toEqual([6, 7])
    expect(second!.record.cost.credits).toBe(2)
    const changed = await sessionOwner.changedCalls(7)
    expect(changed?.entries[0]?.call.cost.credits).toBe(2)
    expect(changed?.entries[0]?.requestSeq).toBeNull()
    expect((await sessionOwner.changedCalls(5))?.entries[0]?.call.cost.credits).toBe(1)
    const linked = projection.openObserverSessionProjection('linked', index)
    const linkedEvents = [
      ...scoped.slice(0, 4),
      event(5, 'step/start', { step: 1 }),
      event(6, 'effect/intent', { effectId: 'linked', kind: 'inference' }),
      { ...event(7, 'request/sent', {}), sourceEventSeqs: [6] },
      event(8, 'cost/ledger', cost('linked')),
      {
        ...event(9, 'tool/call', { toolUseId: 'tool', definitionFingerprint: 'a'.repeat(64) }),
        origin: 'model' as const,
      },
      { ...event(10, 'request/sent', {}), sourceEventSeqs: [6] },
      { ...event(11, 'request/sent', {}), sourceEventSeqs: [6] },
      event(12, 'effect/settled', { effectId: 'linked' }),
      event(13, 'turn/end', { turn: 1, reason: 'completed' }),
    ]
    await linked.fold(linkedEvents)
    expect((await linked.changedCalls(8))?.entries[0]).toMatchObject({
      requestSeq: 7,
      stepStartSeq: 5,
      startedAt: linkedEvents[5]!.ts,
      endedAt: null,
    })
    expect((await linked.changedCalls(10))?.entries[0]?.requestSeq).toBeNull()
    expect((await linked.changedCalls(11))?.entries).toEqual([])
    expect((await linked.changedCalls(12))?.entries[0]?.endedAt).toBe(linkedEvents[11]!.ts)
    expect(await linked.toolProof(9)).toEqual({
      callSeq: 9,
      definitionFingerprint: 'a'.repeat(64),
      version: 'sha256',
    })
    expect(await linked.toolProof(8)).toBeUndefined()
    expect(await linked.hasOpenTurns()).toBe(false)
    // An owner-supplied session key changes only the row keys: the same fold over a fresh index
    // stores every row under that key and answers exactly as the digest-keyed projection did.
    const digestRows = rows,
      before = await sessionOwner.changedCalls(5)
    rows = new Map()
    const keyed = projection.openObserverSessionProjection('session', index, { key: '7' })
    await keyed.fold(scoped)
    expect([...rows.keys()].every((key) => key.startsWith('session/7/live/'))).toBe(true)
    expect(rows.size).toBe([...digestRows.keys()].filter((key) => key.includes(sha256Hex('session'))).length)
    const keyedFirst = await keyed.nextRecord()
    expect(keyedFirst).toEqual({ ...first, key: first!.key.replace(sha256Hex('session'), '7') })
    expect(await keyed.changedCalls(7)).toEqual(changed)
    expect(await keyed.changedCalls(5)).toEqual(before)
  })
})

it('P-1 records only a delegated child its own admitted turns, never its inherited parent prefix', async () => {
  const rows = new Map<string, unknown>()
  const index = {
    async get<T>(key: string): Promise<T | undefined> {
      return structuredClone(rows.get(key)) as T | undefined
    },
    async set(key: string, value: unknown) {
      rows.set(key, structuredClone(value))
    },
    async next<T>(prefix: string, after = prefix): Promise<[string, T] | undefined> {
      const key = [...rows.keys()]
        .sort()
        .find((key) => key.startsWith(prefix) && key > after && rows.get(key) !== null)
      return key ? [key, structuredClone(rows.get(key)) as T] : undefined
    },
    async floor<T>(prefix: string, at: string): Promise<[string, T] | undefined> {
      const key = [...rows.keys()]
        .sort()
        .reverse()
        .find((key) => key.startsWith(prefix) && key <= at && rows.get(key) !== null)
      return key ? [key, structuredClone(rows.get(key)) as T] : undefined
    },
    async transaction<T>(work: () => Promise<T>): Promise<T> {
      return work()
    },
  }
  const admission = (identitySeq: number) => ({
    schemaVersion: 1,
    rulesEventSeq: 2,
    identitySeq,
    rulesDigest,
  })
  // The parent's own ledger up to the spawn: one finished turn and one still open at the boundary (9).
  const parent = [
    event(1, 'session/start', { key: 'parent' }),
    event(2, 'x/observer/rules', { rules, rulesDigest }),
    event(3, 'x/observer/identity', { streamId: 'parent-stream', rulesDigest, rulesEventSeq: 2 }),
    event(4, 'x/observer/local-admission', admission(3)),
    event(5, 'turn/start', { turn: 1, trigger: 'user' }),
    event(6, 'cost/ledger', cost('parent-a')),
    event(7, 'turn/end', { turn: 1, reason: 'completed' }),
    event(8, 'turn/start', { turn: 2, trigger: 'user' }),
    event(9, 'cost/ledger', cost('parent-b')),
  ]
  // The child's reads: that inherited prefix, then its own start, its first (unadmitted) turn, its own
  // enrollment and its first admitted turn.
  const child = [
    ...parent,
    event(10, 'session/start', {
      key: 'parent/c',
      parent: { key: 'parent', boundarySeq: 9 },
      delegation: { kind: 'spawn', creationId: 'parent:main:t2:1', rootTaskId: 'r', generationDepth: 1 },
    }),
    event(11, 'turn/start', { turn: 1, trigger: 'user' }),
    event(12, 'cost/ledger', cost('child-before-admission')),
    event(13, 'turn/end', { turn: 1, reason: 'completed' }),
    event(14, 'x/observer/identity', { streamId: 'child-stream', rulesDigest, rulesEventSeq: 2 }),
    event(15, 'x/observer/local-admission', admission(14)),
    event(16, 'turn/start', { turn: 2, trigger: 'user' }),
    event(17, 'cost/ledger', cost('child-own')),
    event(18, 'turn/end', { turn: 2, reason: 'completed' }),
  ]
  const records = async (owner: ReturnType<typeof projection.openObserverSessionProjection>) => {
    const found: { streamId: string; turnStart: number; sourceCut: number }[] = []
    for (let row = await owner.nextRecord(); row; row = await owner.nextRecord(row.key))
      found.push({
        streamId: row.record.streamId,
        turnStart: row.origin.turnStartSeq,
        sourceCut: row.record.sourceCut,
      })
    return found
  }
  const childOwner = projection.openObserverSessionProjection('parent/c', index)
  await childOwner.fold(child)
  expect(await records(childOwner)).toEqual([{ streamId: 'child-stream', turnStart: 16, sourceCut: 18 }])
  expect(await childOwner.hasOpenTurns()).toBe(false)
  // The parent's own projection of its own rows still records its own turn.
  const parentOwner = projection.openObserverSessionProjection('parent', index)
  await parentOwner.fold(parent)
  expect((await records(parentOwner)).map((row) => row.streamId)).toEqual(['parent-stream'])
})
