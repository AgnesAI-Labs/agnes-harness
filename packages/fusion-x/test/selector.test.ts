import type { AvailableSessionModel } from '@agnes/extension-api'
import { describe, expect, it } from 'vitest'
import snapshot from '../src/rankings/benchmark-snapshot.json' with { type: 'json' }
import { normalizeModelId } from '../src/rankings/normalize.js'
import { previewSelection } from '../src/selector.js'

const priced = (input: number, output: number, cacheRead = input / 10) => ({
  input,
  output,
  cacheRead,
  cacheWrite: cacheRead,
})

function model(
  overrides: Partial<AvailableSessionModel> & Pick<AvailableSessionModel, 'route' | 'id'>,
): AvailableSessionModel {
  return {
    route: overrides.route,
    id: overrides.id,
    name: overrides.name ?? overrides.id,
    ...(overrides.provider === undefined ? {} : { provider: overrides.provider }),
    ...(overrides.authType === undefined ? { authType: 'api-key' } : { authType: overrides.authType }),
    ...(overrides.isAccountPrimary === undefined ? {} : { isAccountPrimary: overrides.isAccountPrimary }),
    reasoning: overrides.reasoning ?? true,
    input: overrides.input ?? ['text'],
    thinkingLevels: overrides.thinkingLevels ?? ['low', 'medium', 'high', 'xhigh'],
    ...(overrides.defaultThinking === undefined ? {} : { defaultThinking: overrides.defaultThinking }),
    contextWindow: overrides.contextWindow ?? 200_000,
    cost: overrides.cost ?? priced(5, 15, 0.5),
    ...(overrides.pricingUnknown === undefined ? {} : { pricingUnknown: overrides.pricingUnknown }),
  }
}

describe('normalizeModelId', () => {
  it('canonicalizes provider prefixes, variant suffixes, decimal separators, dates and preview channels', () => {
    expect(normalizeModelId('openai/GPT-5.4:thinking')).toBe('gpt-5-4')
    expect(normalizeModelId('~claude-opus-4-5-20251101')).toBe('claude-opus-4-5')
    expect(normalizeModelId('google/gemini-3.1-pro-preview')).toBe('gemini-3-1-pro')
    expect(normalizeModelId('xai/grok-4-20-beta:free')).toBe('grok-4-20')
    expect(normalizeModelId('deepseek-v3.2')).toBe('deepseek-chat')
    expect(normalizeModelId('deepseek-v3.2-thinking')).toBe('deepseek-reasoner')
    expect(normalizeModelId('kilo/anthropic/claude-fable-5.2')).toBe('claude-fable-5-2')
    expect(normalizeModelId('codex/gpt-6.3-astra')).toBe('gpt-6-3-astra')
    expect(normalizeModelId('grok/grok-4.7@500k')).toBe('grok-4-7')
    expect(normalizeModelId('tokenhub-intl/deepseek-v4.1-flash-1214')).toBe('deepseek-v4-1-flash')
    expect(normalizeModelId('deepseek/deepseek-flash')).toBe('deepseek-v4-1-flash')
    expect(normalizeModelId('opencode-zen-free/deepseek-v4.1-flash-free')).toBe('deepseek-v4-1-flash')
    expect(normalizeModelId('kimi-code-cn/k3')).toBe('kimi-k3')
    expect(normalizeModelId('kimi-coding/k3-256k')).toBe('kimi-k3')
    expect(normalizeModelId('kimi-coding/k3.1-pro')).toBe('kimi-k3')
    expect(normalizeModelId('us.anthropic.claude-fable-5-2')).toBe('claude-fable-5-2')
    expect(normalizeModelId('anthropic.claude-haiku-4-5-20251001-v1:0')).toBe('claude-haiku-4-5')
    expect(normalizeModelId('deepseek/deepseek-v3')).toBe('deepseek-v3')
  })

  it('never promotes tiered model IDs to the flagship family root', () => {
    expect(normalizeModelId('gpt-5-mini')).toBe('gpt-5-mini')
    expect(normalizeModelId('openai/gpt-5.4-nano')).toBe('gpt-5-4-nano')
    expect(normalizeModelId('gemini-2.5-flash-lite-preview')).toBe('gemini-2-5-flash-lite')
    expect(normalizeModelId('claude-haiku-4-5-20251001')).toBe('claude-haiku-4-5')
    expect(normalizeModelId('openai/gpt-5.6-sol')).toBe('gpt-5-6-sol')
    expect(normalizeModelId('openai/gpt-6.2-sol-healthcare')).toBe('gpt-6-2-sol-healthcare')
    expect(normalizeModelId('openai/gpt-5.1')).toBe('gpt-5-1')
    expect(normalizeModelId('zai/glm-5.2')).toBe('glm-5-2')
    expect(normalizeModelId('openai/gpt-5.4-pro')).toBe('gpt-5-4-pro')
    expect(normalizeModelId('anthropic/claude-sonnet-4-6-max')).toBe('claude-sonnet-4-6-max')
  })
})

describe('previewSelection gates', () => {
  it('fails closed when two routes are the same semantic model and keeps all candidates in the error preview', () => {
    const catalog = [model({ route: 'openai', id: 'gpt-5' }), model({ route: 'azure', id: 'gpt-5' })]
    const preview = previewSelection(catalog)
    expect(preview.eligible).toBe(false)
    expect(preview.distinctCanonicalCount).toBe(1)
    expect(preview.models).toEqual([
      { selector: 'azure/gpt-5', canonicalId: 'gpt-5' },
      { selector: 'openai/gpt-5', canonicalId: 'gpt-5' },
    ])
    expect(preview.resolvedSelection).toBeNull()
    expect(preview.rationale).toBeNull()
    expect(preview.error).toContain('at least 2 distinct')
  })

  it('accepts the complete model list of direct providers rather than applying an aggregate-size cap', () => {
    const direct = Array.from({ length: 20 }, (_, index) =>
      model({ route: 'anthropic', provider: 'anthropic', id: `claude-test-${index}` }),
    )
    const preview = previewSelection([...direct, model({ route: 'openai', provider: 'openai', id: 'gpt-5' })])
    expect(preview.eligible).toBe(true)
    expect(preview.models.filter(({ selector }) => selector.startsWith('anthropic/'))).toHaveLength(20)
  })

  it('includes only the account primary and explicit allowlist entries for aggregator providers', () => {
    const catalog = [
      model({ route: 'openrouter', provider: 'openrouter', id: 'gpt-5', isAccountPrimary: true }),
      model({ route: 'openrouter', provider: 'openrouter', id: 'gpt-5.4' }),
      ...Array.from({ length: 8 }, (_, index) =>
        model({ route: 'openrouter', provider: 'openrouter', id: `unreviewed-${index}` }),
      ),
    ]
    const preview = previewSelection(catalog, undefined, { extraCandidateModels: ['openrouter/gpt-5.4'] })
    expect(preview.models).toEqual([
      { selector: 'openrouter/gpt-5', canonicalId: 'gpt-5' },
      { selector: 'openrouter/gpt-5.4', canonicalId: 'gpt-5-4' },
    ])
    expect(preview.eligible).toBe(true)
  })
})

describe('previewSelection benchmark branches', () => {
  it('uses benchmark quality and the alpha/beta blended-cost gate for priced selections', () => {
    const preview = previewSelection([
      model({ route: 'openai', id: 'gpt-5.4', cost: priced(10, 30, 1) }),
      model({ route: 'openai', id: 'gpt-5-mini', cost: priced(1, 2, 0.1) }),
    ])
    expect(preview.eligible).toBe(true)
    expect(preview.resolvedSelection?.planner.selector).toBe('openai/gpt-5.4')
    expect(preview.resolvedSelection?.worker.selector).toBe('openai/gpt-5-mini')
    expect(preview.resolvedSelection?.rationale.strategy).toBe('benchmark-priced')
    expect(preview.resolvedSelection?.planner.blendedCost).toBeCloseTo(10.5)
    expect(preview.resolvedSelection?.worker.blendedCost).toBeCloseTo(0.8)
    expect(preview.resolvedSelection?.planner.defaultThinking).toBe('high')
    expect(preview.resolvedSelection?.worker.defaultThinking).toBe('medium')
  })

  it('selects a non-flagship capability-cost Pareto frontier worker rather than chasing a second flagship or the cheapest floor model', () => {
    const preview = previewSelection([
      model({
        route: 'anthropic',
        id: 'claude-fable-5.2',
        input: ['text', 'image'],
        cost: priced(8, 40, 0.2),
      }),
      model({
        route: 'google',
        id: 'gemini-4-neon',
        input: ['text', 'image'],
        cost: priced(3, 15, 0.15),
      }),
      model({
        route: 'openai',
        id: 'gpt-6.2-sol',
        input: ['text', 'image'],
        cost: priced(2, 10, 0.1),
      }),
      model({
        route: 'openai',
        id: 'gpt-6.1-sol',
        input: ['text', 'image'],
        cost: priced(2, 10, 0.1),
      }),
      model({
        route: 'openai',
        id: 'gpt-5.4',
        input: ['text', 'image'],
        cost: priced(2.5, 15, 0.25),
      }),
      model({
        route: 'google',
        id: 'gemini-3-flash',
        input: ['text', 'image'],
        cost: priced(0.5, 3, 0.05),
      }),
      model({
        route: 'kiro',
        id: 'minimax-m2.5',
        reasoning: false,
        thinkingLevels: [],
        cost: priced(0.3, 1.2, 0.03),
      }),
    ])
    expect(preview.eligible).toBe(true)
    expect(preview.resolvedSelection?.planner.selector).toBe('anthropic/claude-fable-5.2')
    expect(preview.resolvedSelection?.worker.selector).toBe('openai/gpt-6.2-sol')
    expect(preview.resolvedSelection?.rationale.strategy).toBe('benchmark-priced')
    expect(preview.resolvedSelection?.planner.defaultThinking).toBe('high')
    expect(preview.resolvedSelection?.worker.defaultThinking).toBe('medium')
  })

  it('uses the second priced tier below 85 percent of planner cost, then warns when no priced worker qualifies', () => {
    const planner = model({ route: 'openai', id: 'gpt-5.4', cost: priced(10, 30, 1) })
    const secondPriority = previewSelection([
      planner,
      model({ route: 'openai', id: 'gpt-5-mini', cost: priced(0, 24, 0) }),
    ])
    expect(secondPriority.resolvedSelection?.worker.selector).toBe('openai/gpt-5-mini')
    expect(secondPriority.resolvedSelection?.worker.blendedCost).toBeCloseTo(6)
    expect(secondPriority.resolvedSelection?.rationale.strategy).toBe('benchmark-priced')
    expect(secondPriority.resolvedSelection?.rationale.warnings).toEqual([])

    const noCheaper = previewSelection([
      planner,
      model({ route: 'openai', id: 'gpt-5-mini', cost: priced(0, 40, 0) }),
    ])
    expect(noCheaper.resolvedSelection?.worker.selector).toBe('openai/gpt-5-mini')
    expect(noCheaper.resolvedSelection?.rationale.strategy).toBe('benchmark-tier-hint')
    expect(noCheaper.resolvedSelection?.rationale.warnings).toContain('no_cheaper_qualified_worker')
  })

  it('does not treat OAuth or unknown pricing as zero cost and falls back to tier hints', () => {
    const preview = previewSelection([
      model({ route: 'openai', id: 'gpt-5.4', authType: 'oauth', cost: priced(0, 0, 0) }),
      model({ route: 'openai', id: 'gpt-5-mini', authType: 'oauth', cost: priced(0, 0, 0) }),
      model({ route: 'openai', id: 'gpt-5.2', cost: priced(4, 12, 0.4) }),
    ])
    expect(preview.eligible).toBe(true)
    expect(preview.resolvedSelection?.planner.selector).toBe('openai/gpt-5.4')
    expect(preview.resolvedSelection?.planner.costKnown).toBe(false)
    expect(preview.resolvedSelection?.planner.blendedCost).toBeUndefined()
    expect(preview.resolvedSelection?.worker.selector).toBe('openai/gpt-5.2')
    expect(preview.resolvedSelection?.worker.costKnown).toBe(true)
    expect(preview.resolvedSelection?.rationale.strategy).toBe('benchmark-tier-hint')
  })

  it('uses heuristic fallback when no remaining candidate has a benchmark score', () => {
    const preview = previewSelection([
      model({ route: 'local', id: 'zeta-unranked', cost: priced(9, 20, 1) }),
      model({ route: 'local', id: 'alpha-unranked', cost: priced(1, 2, 0.1) }),
    ])
    expect(preview.eligible).toBe(true)
    expect(preview.resolvedSelection?.rationale.strategy).toBe('heuristic-fallback')
    expect(preview.resolvedSelection?.worker.selector).toBe('local/alpha-unranked')
  })
})

describe('previewSelection manual constraints and determinism', () => {
  it('makes an auto planner respect a manual worker semantic exclusion across duplicate routes', () => {
    const preview = previewSelection(
      [
        model({ route: 'openai', id: 'gpt-5.4' }),
        model({ route: 'azure', id: 'gpt-5.4' }),
        model({ route: 'anthropic', id: 'claude-opus-4.6' }),
      ],
      { worker: 'azure/gpt-5.4' },
    )
    expect(preview.eligible).toBe(true)
    expect(preview.resolvedSelection?.mode).toEqual({ planner: 'auto', worker: 'manual' })
    expect(preview.resolvedSelection?.planner.selector).toBe('anthropic/claude-opus-4.6')
    expect(preview.resolvedSelection?.worker.selector).toBe('azure/gpt-5.4')
  })

  it('locks valid manual planner and worker choices and rejects semantic duplication', () => {
    const catalog = [
      model({ route: 'openai', id: 'gpt-5.4' }),
      model({ route: 'openai', id: 'gpt-5-mini' }),
      model({ route: 'azure', id: 'gpt-5.4' }),
    ]
    const manual = previewSelection(catalog, { planner: 'openai/gpt-5.4', worker: 'openai/gpt-5-mini' })
    expect(manual.eligible).toBe(true)
    expect(manual.resolvedSelection?.mode).toEqual({ planner: 'manual', worker: 'manual' })
    expect(manual.resolvedSelection?.rationale.strategy).toBe('manual')

    const redundantRoutes = previewSelection(catalog, { planner: 'openai/gpt-5.4', worker: 'azure/gpt-5.4' })
    expect(redundantRoutes.eligible).toBe(false)
    expect(redundantRoutes.error).toContain('semantically_distinct')
    expect(redundantRoutes.resolvedSelection).toBeNull()

    const duplicate = previewSelection(catalog, { planner: 'openai/gpt-5.4', worker: 'openai/gpt-5.4' })
    expect(duplicate.eligible).toBe(false)
    expect(duplicate.error).toContain('semantically_distinct')
    expect(duplicate.resolvedSelection).toBeNull()
  })

  it('uses configured default choices while allowing explicit auto choices to override them', () => {
    const catalog = [model({ route: 'openai', id: 'gpt-5.4' }), model({ route: 'openai', id: 'gpt-5-mini' })]
    const config = { defaultPlanner: 'openai/gpt-5.4', defaultWorker: 'openai/gpt-5-mini' }
    expect(previewSelection(catalog, undefined, config).resolvedSelection?.mode).toEqual({
      planner: 'manual',
      worker: 'manual',
    })
    expect(
      previewSelection(catalog, { planner: 'auto', worker: 'auto' }, config).resolvedSelection?.mode,
    ).toEqual({
      planner: 'auto',
      worker: 'auto',
    })
  })

  it('returns byte-for-byte equivalent previews when equivalent catalog entries are reordered', () => {
    const catalog = [
      model({ route: 'openai', id: 'gpt-5.4', cost: priced(10, 30, 1) }),
      model({ route: 'openai', id: 'gpt-5-mini', cost: priced(1, 2, 0.1) }),
      model({ route: 'anthropic', id: 'claude-haiku-4.5', cost: priced(2, 8, 0.2) }),
    ]
    expect(previewSelection([...catalog].reverse())).toEqual(previewSelection(catalog))
    expect(previewSelection(catalog)).toEqual(previewSelection(catalog))
  })

  it('keeps second-priority workers above minScore instead of falling back to an under-qualified cheap model', () => {
    // Planner claude-fable-5-2 (score 65, cost 12.1). Neither worker passes BETA (<= 6.655) with ALPHA (>= 46.8):
    // claude-opus-4-6 (flagship, score 53.3 >= 39, cost 9.6 <= 10.285) passes second-priority minScore,
    // while gpt-5-nano (fast, score 28.0 < 39, cost 0.2) does not.
    const preview = previewSelection([
      model({ route: 'anthropic', id: 'claude-fable-5.2', cost: priced(8, 40, 0.2) }),
      model({ route: 'anthropic', id: 'claude-opus-4.6', cost: priced(6, 30, 1.2) }),
      model({ route: 'openai', id: 'gpt-5-nano', cost: priced(0.1, 0.4, 0.02) }),
    ])
    expect(preview.eligible).toBe(true)
    expect(preview.resolvedSelection?.planner.selector).toBe('anthropic/claude-fable-5.2')
    expect(preview.resolvedSelection?.worker.selector).toBe('anthropic/claude-opus-4.6')
  })

  it('applies independent plannerThinking and workerThinking overrides and fails closed on invalid or unsupported levels', () => {
    const catalog = [
      model({
        route: 'anthropic',
        id: 'claude-opus-4-6',
        thinkingLevels: ['low', 'medium', 'high', 'xhigh'],
        cost: priced(15, 75, 1.5),
      }),
      model({
        route: 'openai',
        id: 'gpt-5-mini',
        thinkingLevels: ['off', 'low', 'medium'],
        cost: priced(1, 4, 0.1),
      }),
    ]
    const overridden = previewSelection(catalog, {
      plannerThinking: 'xhigh',
      workerThinking: 'low',
    })
    expect(overridden.eligible).toBe(true)
    expect(overridden.resolvedSelection?.planner.defaultThinking).toBe('xhigh')
    expect(overridden.resolvedSelection?.worker.defaultThinking).toBe('low')

    const defaulted = previewSelection(catalog, {
      planner: 'anthropic/claude-opus-4-6',
      worker: 'openai/gpt-5-mini',
      plannerThinking: 'default',
      workerThinking: 'auto',
    })
    expect(defaulted.eligible).toBe(true)
    expect(defaulted.resolvedSelection?.planner.defaultThinking).toBeNull()
    expect(defaulted.resolvedSelection?.worker.defaultThinking).toBe('medium')

    const invalid = previewSelection(catalog, { plannerThinking: 'turbo' })
    expect(invalid.eligible).toBe(false)
    expect(invalid.error).toContain('invalid_planner_thinking')

    const unsupported = previewSelection(catalog, { workerThinking: 'xhigh' })
    expect(unsupported.eligible).toBe(false)
    expect(unsupported.error).toContain('unsupported_worker_thinking')
  })
})

describe('benchmark snapshot evidence', () => {
  it('covers the required mainstream coding model families', () => {
    const canonicalIds = new Set(snapshot.models.map((entry) => entry.canonicalId))
    for (const canonicalId of [
      'claude-fable-5-2',
      'claude-fable-5-1',
      'claude-opus-5-5',
      'claude-sonnet-5-5',
      'claude-haiku-5-5',
      'claude-opus-4-6',
      'claude-opus-4-5',
      'claude-sonnet-4-6',
      'claude-sonnet-4-5',
      'claude-haiku-4-5',
      'gpt-6-3-astra',
      'gpt-6-2-astra',
      'gpt-6-2-sol',
      'gpt-6-1-sol',
      'gpt-6-1-terra',
      'gpt-5-4',
      'gpt-5-3-codex',
      'gpt-5-2',
      'gpt-5',
      'gpt-5-mini',
      'gpt-5-nano',
      'o3',
      'o4-mini',
      'gemini-4-neon',
      'gemini-4-carbon',
      'gemini-4-hydrogen',
      'gemini-3-1-pro',
      'gemini-3-pro',
      'gemini-2-5-pro',
      'gemini-3-flash',
      'gemini-2-5-flash',
      'gemini-2-5-flash-lite',
      'deepseek-v4-1-flash',
      'deepseek-reasoner',
      'deepseek-r1',
      'deepseek-chat',
      'deepseek-v3',
      'qwen3-7-max',
      'minimax-m4',
      'minimax-m2-5',
      'glm-5-4',
      'glm-5',
      'kimi-k3',
      'kimi-k2-5',
      'grok-4-7',
      'grok-4-3',
    ]) {
      expect(canonicalIds.has(canonicalId), canonicalId).toBe(true)
    }
  })

  it('keeps every component marked as measured or estimated with traceable evidence', () => {
    const sourceIds = new Set(Object.keys(snapshot.sources))
    let estimatedComponents = 0
    for (const entry of snapshot.models) {
      expect(entry.compositeScore).toBeGreaterThan(0)
      expect(entry.compositeScore).toBeCloseTo(Math.round(entry.scores.aaIntelligenceIndex * 10) / 10, 5)
      for (const evidence of Object.values(entry.scoreEvidence)) {
        expect(['measured', 'estimated']).toContain(evidence.status)
        if (evidence.status === 'measured') {
          expect(evidence).toHaveProperty('sourceId')
          expect(
            'sourceId' in evidence &&
              typeof evidence.sourceId === 'string' &&
              sourceIds.has(evidence.sourceId),
          ).toBe(true)
          expect(evidence).toHaveProperty('sourceLabel')
        } else {
          estimatedComponents += 1
          expect(evidence).toHaveProperty('derivedFrom')
        }
      }
    }
    expect(estimatedComponents).toBeGreaterThan(0)
    expect(Object.values(snapshot.sources).every((source) => source.url.startsWith('https://'))).toBe(true)
  })
})
