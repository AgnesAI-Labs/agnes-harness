import type { Event } from '@agnes/core-common/types'
import type { ModelRecord } from '@agnes/protocol'
import { describe, expect, it } from 'vitest'
import { UIProjectionCell } from '../src/project/ui.js'
import { contextTokensAtCut, projectUsage } from '../src/project/usage.js'

const model: ModelRecord = {
  id: 'deepseek-v4-pro',
  name: 'DeepSeek V4 Pro',
  api: 'openai-completions',
  route: 'agnes-api',
  baseUrl: 'https://api.agnes-ai.cn/v1',
  reasoning: true,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1_000_000,
  maxTokens: 8192,
  toolCallFormats: ['native'],
  thinkingReplay: 'native',
  contract_id: null,
}

const row = (seq: number, data: Record<string, unknown>, lane = 'main'): Event =>
  ({
    seq,
    ts: '2026-09-11T00:00:00.000Z',
    id: `01K000000000000000000000${String(seq).padStart(2, '0')}`,
    type: 'cost/ledger',
    data,
    actor: { id: 'system', org: 'local', role: 'system', deptPath: [], attrs: {} },
    origin: 'system',
    trust: 'trusted',
    lane,
    v: 1,
  }) as Event

const cost = (
  effectId: string,
  tokens: { input: number; output: number; cacheRead?: number; cacheWrite?: number; reasoning?: number },
  extra: Record<string, unknown> = {},
) => ({
  purpose: 'inference',
  effectId,
  tokens: { cacheRead: 0, cacheWrite: 0, ...tokens },
  creditSource: 'gateway',
  model: model.id,
  ...extra,
})

const gatewayBilling = (usdMicros: number) => ({ usdMicros, source: 'gateway', subscription: true })

const input = (events: Event[], overrides: Partial<Parameters<typeof projectUsage>[0]> = {}) => ({
  events,
  upto: 99,
  lane: 'main',
  route: 'agnes-api',
  model,
  thinking: 'high' as const,
  contextTokens: 2_000,
  autoCompact: true,
  ...overrides,
})

describe('projectUsage', () => {
  it('retains reported zero while legacy zero is unknown at the same source cut', () => {
    const reported = Object.fromEntries(
      ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning'].map((key) => [key, { state: 'reported' }]),
    )
    const a = row(1, cost('a', { input: 10, output: 2, reasoning: 0 }, { tokenObservation: reported }))
    const b = row(2, cost('b', { input: 3, output: 1 }))
    const first = projectUsage(input([a], { upto: 1 }))
    expect(first.observedTokens?.cacheRead.value).toBe(0)
    expect(first.observedTokens?.input.value).toBe(10)
    const partial = projectUsage(input([a, b]))
    expect(partial.observedTokens?.cacheRead.value).toBeNull()
    expect(partial.observedTokens?.input.value).toBeNull()
    expect(partial.totals.input).toBe(13)
  })

  it('ignores adjustments whose original row belongs to a different lane', () => {
    const other = row(1, cost('other', { input: 4, output: 1 }, { credits: 9 }), 'background')
    const own = row(2, cost('own', { input: 2, output: 1 }, { credits: 3 }))
    const adjustment = row(
      3,
      cost('adjust', { input: 0, output: 0 }, { adjustment: { of: 1, delta: 5, reason: 'settled' } }),
    )
    expect(projectUsage(input([other, own, adjustment])).credits?.amount).toBe(3)
    const ownAdjustment = row(
      4,
      cost(
        'own-adjust',
        { input: 0, output: 0 },
        {
          adjustment: { of: 2, delta: 2, reason: 'settled' },
        },
      ),
      'settlement',
    )
    const events = [other, own, adjustment, ownAdjustment]
    expect(projectUsage(input(events)).credits?.amount).toBe(5)
    const cell = new UIProjectionCell('synthetic')
    cell.apply(events)
    expect(cell.usage(input(events)).credits?.amount).toBe(5)
  })

  it.each([
    ['approval-guardian', { input: 1024, output: 0 }, 0.5, { input: 1034, output: 2 }],
    ['media', { input: 2048, output: 64 }, 0.75, { input: 2058, output: 66 }],
    // Its failed rows are all zero and its wide request can be larger or smaller than the context.
    ['compaction', { input: 9000, output: 900 }, 0.5, { input: 9010, output: 902 }],
    // A model call made by a loop outside the conversation: it costs, but it is not the context.
    ['side-call', { input: 4096, output: 128 }, 0.25, { input: 4106, output: 130 }],
  ] as const)(
    'counts %s cost without replacing the inference context anchor',
    (purpose, tokens, credits, totals) => {
      const inference = row(1, cost('inference-1', { input: 10, output: 2, cacheRead: 3, cacheWrite: 4 }))
      const other = row(2, cost(`${purpose}-1`, tokens, { purpose, credits }))
      expect(contextTokensAtCut([inference, other], 'main', 2)).toBe(19)
      expect(projectUsage(input([inference, other]))).toMatchObject({
        totals: { ...totals, cacheRead: 3, cacheWrite: 4 },
        credits: { amount: credits },
      })
    },
  )

  it('keeps a large conversation anchor after side calls, while their spend and calls still count', () => {
    const inference = row(
      1,
      cost('inference-1', { input: 180_000, output: 400 }, { credits: 2, billing: gatewayBilling(200) }),
    )
    const sideCalls = [
      row(
        2,
        cost(
          'side:1',
          { input: 189, output: 12 },
          { purpose: 'side-call', credits: 0.5, billing: gatewayBilling(50) },
        ),
      ),
      row(
        3,
        cost(
          'side:2',
          { input: 40, output: 0 },
          { purpose: 'side-call', credits: 0.25, creditSource: 'estimated', interrupted: true },
        ),
      ),
    ]
    expect(contextTokensAtCut([inference, ...sideCalls], 'main', 3)).toBe(180_400)
    expect(projectUsage(input([inference, ...sideCalls]))).toMatchObject({
      totals: { input: 180_229, output: 412, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
      credits: { amount: 2.75, source: 'estimated', complete: true },
      cost: { usdMicros: 250 },
    })
  })

  it('anchors the context at the estimate a compaction leaves behind, until the next request', () => {
    const inference = row(1, cost('inference-1', { input: 10, output: 2, cacheRead: 3, cacheWrite: 4 }))
    const end = { ...row(2, { tokensAfter: 7 }), type: 'x/core/compaction-end' } as Event
    const node = {
      ...row(3, { content: [{ type: 'text', text: 'x'.repeat(40) }] }),
      type: 'user/message',
    } as Event
    expect(contextTokensAtCut([inference, end], 'main', 2)).toBe(7)
    expect(contextTokensAtCut([inference, end, node], 'main', 3)).toBe(17)
  })

  it('starts child billing at the global fork boundary and ignores late parent adjustments', () => {
    const parent = row(
      1,
      cost(
        'parent',
        { input: 10, output: 2 },
        {
          credits: 4,
          billing: { usdMicros: 100, source: 'gateway', subscription: true },
        },
      ),
      'side',
    )
    const { lane: _parentLane, ...startBase } = row(2, {})
    const start: Event = {
      ...startBase,
      type: 'session/start',
      data: { parent: { sessionKey: 'parent', boundarySeq: 1 } },
    }
    const adjustment = row(
      3,
      cost(
        'parent-adjustment',
        { input: 0, output: 0 },
        {
          adjustment: { of: 1, delta: -2, usdMicrosDelta: -50, reason: 'reconciled' },
        },
      ),
    )
    const child = row(
      4,
      cost(
        'child',
        { input: 3, output: 1 },
        {
          credits: 1,
          billing: { usdMicros: 25, source: 'gateway', subscription: true },
        },
      ),
    )

    expect(projectUsage(input([parent, start, adjustment, child]))).toMatchObject({
      totals: { input: 3, output: 1, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
      credits: { amount: 1, source: 'gateway', complete: true },
      cost: { usdMicros: 25, source: 'gateway', subscription: true },
    })
  })

  it('counts ordinary and interrupted rows at the lane/cut while retaining known partial cost', () => {
    const events = [
      row(
        1,
        cost(
          'e1',
          { input: 10, output: 2, cacheRead: 3, cacheWrite: 4, reasoning: 1 },
          {
            billing: { usdMicros: 100, source: 'gateway', subscription: true },
          },
        ),
      ),
      row(
        2,
        cost(
          'e2',
          { input: 5, output: 1 },
          {
            interrupted: true,
            billing: { usdMicros: 50, source: 'gateway', subscription: true },
          },
        ),
      ),
      row(3, cost('other', { input: 999, output: 999 }), 'side'),
      row(4, cost('e3', { input: 2, output: 3 })),
      row(
        5,
        cost(
          'late',
          { input: 100, output: 100 },
          {
            billing: { usdMicros: 900, source: 'gateway', subscription: true },
          },
        ),
      ),
    ]
    expect(projectUsage(input(events, { upto: 4 }))).toEqual({
      observedTokens: {
        input: { state: 'unknown', value: null },
        output: { state: 'unknown', value: null },
        cacheRead: { state: 'unknown', value: null },
        cacheWrite: { state: 'unknown', value: null },
        reasoning: { state: 'unknown', value: null },
      },
      reasoningComplete: false,
      billingComplete: false,
      totals: { input: 17, output: 6, cacheRead: 3, cacheWrite: 4, reasoning: 1 },
      cost: { usdMicros: 150, source: 'estimated', subscription: true },
      context: { source: 'estimated', tokens: 2_000, window: 1_000_000, autoCompact: true },
      model: { route: 'agnes-api', id: 'deepseek-v4-pro', thinking: 'high', maxTokens: 8192 },
      cache: { hitRate: 3 / 19 },
    })
  })

  it('projectUsage reports the refinement lane separately', () => {
    const events = [
      row(1, cost('inference-1', { input: 10, output: 2 }, { credits: 1 })),
      row(2, cost('rsi-1', { input: 100, output: 20 }, { purpose: 'side-call', credits: 0.5 }), 'refinement'),
      row(3, cost('other-1', { input: 7, output: 7 }, { credits: 9 }), 'side'),
    ]
    // One lane, as before: the refinement spend is not in it and no breakdown is given.
    const one = projectUsage(input(events))
    expect(one.totals).toMatchObject({ input: 10, output: 2 })
    expect(one).not.toHaveProperty('byLane')
    // The session view reads the refinement lane too: it counts in the total and has its own row.
    const both = projectUsage({ ...input(events), lanes: ['refinement'] })
    expect(both.totals).toMatchObject({ input: 110, output: 22 })
    expect(both.credits).toMatchObject({ amount: 1.5 })
    expect(both.byLane).toEqual({
      main: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, reasoning: 0, credits: 1 },
      refinement: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: 0, credits: 0.5 },
    })
    // The context estimate is the conversation's alone.
    expect(both.context.tokens).toBe(one.context.tokens)
    // With nothing spent on the extra lane the view is exactly the one-lane view.
    expect(projectUsage({ ...input(events.slice(0, 1)), lanes: ['refinement'] })).toEqual(
      projectUsage(input(events.slice(0, 1))),
    )
  })

  it('gives the refinement lane its own dollars so a client can set them apart', () => {
    const events = [
      row(1, cost('inference-1', { input: 10, output: 2 }, { credits: 1, billing: gatewayBilling(3_000) })),
      row(
        2,
        cost('rsi-1', { input: 100, output: 20 }, { purpose: 'side-call', billing: gatewayBilling(40_000) }),
        'refinement',
      ),
      row(
        3,
        cost(
          'rsi-1-adjust',
          { input: 0, output: 0 },
          { adjustment: { of: 2, delta: 0, usdMicrosDelta: -5_000, reason: 'settle' } },
        ),
        'refinement',
      ),
    ]
    const view = projectUsage({ ...input(events), lanes: ['refinement'] })
    expect(view.cost?.usdMicros).toBe(38_000)
    // The generated type of the per-lane record is `{}`, so it is read through a cast.
    const lanes = view.byLane as Record<string, { usdMicros?: number }>
    expect(lanes.main).toMatchObject({ usdMicros: 3_000 })
    expect(lanes.refinement).toMatchObject({ usdMicros: 35_000 })
  })

  it('reports cumulative cache hit rate alongside totals', () => {
    const events = [
      row(1, cost('e1', { input: 500, output: 10, cacheRead: 9000, cacheWrite: 0 })),
      row(2, cost('e2', { input: 9500, output: 10, cacheRead: 0, cacheWrite: 0 })),
    ]
    const view = projectUsage(input(events))
    // (9000 + 0) read out of (500+9000+0) + (9500+0+0) = 9500 + 9500 = 19000 total prompt tokens.
    expect(view.cache?.hitRate).toBeCloseTo(9000 / 19000)
  })

  it('deduplicates effects and applies signed billing adjustments without recounting tokens', () => {
    const events = [
      row(
        1,
        cost(
          'e1',
          { input: 10, output: 2 },
          {
            billing: { usdMicros: 100, source: 'estimated', subscription: false },
          },
        ),
      ),
      row(
        2,
        cost(
          'e1',
          { input: 10, output: 2 },
          {
            billing: { usdMicros: 100, source: 'estimated', subscription: false },
          },
        ),
      ),
      row(
        3,
        cost(
          'adjust-e1',
          { input: 500, output: 500 },
          {
            adjustment: { of: 1, delta: -0.5, usdMicrosDelta: -25, reason: 'reconciled' },
          },
        ),
      ),
    ]
    expect(projectUsage(input(events))).toMatchObject({
      totals: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
      cost: { usdMicros: 75, source: 'estimated', subscription: false },
    })
  })

  it('omits dollars when no row has billing instead of inventing zero from credits', () => {
    const view = projectUsage(
      input([row(1, cost('e1', { input: 1, output: 1 }, { credits: 99 }))], {
        contextTokens: 0,
        autoCompact: false,
      }),
    )
    expect(view.cost).toBeUndefined()
    expect(view.context).toEqual({ source: 'estimated', tokens: 0, window: 1_000_000, autoCompact: false })
  })

  it('projects an empty session and changes route/model/thinking only from explicit effective input', () => {
    expect(projectUsage(input([]))).toMatchObject({
      totals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
      model: { route: 'agnes-api', id: 'deepseek-v4-pro', thinking: 'high', maxTokens: 8192 },
    })
    const switched = { ...model, id: 'agnes-2.5-flash', contextWindow: 128_000 }
    expect(
      projectUsage(input([], { route: 'agnes-backup', model: switched, thinking: 'low' })),
    ).toMatchObject({
      context: { window: 128_000 },
      model: { route: 'agnes-backup', id: 'agnes-2.5-flash', thinking: 'low' },
    })
  })
})

it('accounts for more than a budget page and keeps absent credits distinct from zero', () => {
  const events = Array.from({ length: 205 }, (_, i) =>
    row(i + 1, cost(`e${i}`, { input: 1, output: 2, reasoning: 0 }, { credits: 1 })),
  )
  events.push(row(206, cost('missing', { input: 1, output: 1 })))
  const result = projectUsage(input(events, { upto: 206 }))
  expect(result.totals).toMatchObject({ input: 206, output: 411 })
  expect(result.credits).toEqual({ amount: 205, complete: false, source: 'estimated' })
  expect(result.reasoningComplete).toBe(false)
  expect(result.cost).toBeUndefined()
})
