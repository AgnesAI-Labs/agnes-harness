import type { AvailableSessionModel } from '@agnes/extension-api'
import type { ThinkingLevel } from '@agnes/protocol'
import snapshotJson from './rankings/benchmark-snapshot.json' with { type: 'json' }
import { type BenchmarkSnapshotModel, normalizeModelId } from './rankings/normalize.js'
import type {
  FusionChoices,
  FusionConfig,
  FusionPreview,
  FusionRoleTarget,
  FusionSelection,
} from './types.js'

const MIN_FUSION_MODELS = 2
const PLANNER_MIN_CONTEXT_WINDOW = 64_000
const ALPHA = 0.72
const SECOND_PRIORITY_MIN_ALPHA = 0.6
const BETA = 0.55
const SECOND_PRIORITY_COST_FACTOR = 0.85
const PARETO_COST_WEIGHT = 0.65
const PARETO_TIE_EPSILON = 1e-9
const AGGREGATOR_PROVIDERS: Record<string, true> = {
  openrouter: true,
  together: true,
  huggingface: true,
  nvidia: true,
  fireworks: true,
}
const LIGHTWEIGHT_NAME = /flash|mini|lite|haiku|nano|fast|small/i
const THINKING_RANK: Record<ThinkingLevel, number> = {
  off: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
}

type Snapshot = {
  readonly snapshotId: string
  readonly models: readonly BenchmarkSnapshotModel[]
}

type Candidate = {
  readonly route: string
  readonly model: string
  readonly selector: string
  readonly canonicalId: string
  readonly reasoning: boolean
  readonly input: readonly ('text' | 'image')[]
  readonly supportedThinking: readonly ThinkingLevel[]
  readonly contextWindow: number
  readonly costKnown: boolean
  readonly blendedCost: number | undefined
  readonly compositeScore: number | undefined
  readonly tierHint: BenchmarkSnapshotModel['tierHint'] | undefined
}

type Choice = { readonly auto: true } | { readonly auto: false; readonly selector: string }
type Strategy = FusionSelection['rationale']['strategy']
type WorkerResult = {
  readonly candidate: Candidate
  readonly strategy: Strategy
  readonly warnings: string[]
}

const snapshot = snapshotJson as unknown as Snapshot
const benchmarkByCanonical = new Map(snapshot.models.map((model) => [model.canonicalId, model]))

function selectorOf(model: AvailableSessionModel): string {
  return `${model.route}/${model.id}`
}

function isCandidateModel(model: AvailableSessionModel, extraCandidates: ReadonlySet<string>): boolean {
  if (!model.route || !model.id) return false
  const provider = (model.provider ?? model.route).trim().toLowerCase()
  if (AGGREGATOR_PROVIDERS[provider] !== true) return true
  return model.isAccountPrimary === true || extraCandidates.has(selectorOf(model))
}

function blendedCost(model: AvailableSessionModel): number {
  return 0.25 * model.cost.input + 0.5 * model.cost.cacheRead + 0.25 * model.cost.output
}

function enrich(model: AvailableSessionModel): Candidate {
  const canonicalId = normalizeModelId(model.id)
  const benchmark = benchmarkByCanonical.get(canonicalId)
  const costKnown =
    model.pricingUnknown !== true &&
    model.authType?.toLowerCase() !== 'oauth' &&
    model.cost.input + model.cost.output > 0
  return {
    route: model.route,
    model: model.id,
    selector: selectorOf(model),
    canonicalId,
    reasoning: model.reasoning,
    input: model.input,
    supportedThinking: model.thinkingLevels,
    contextWindow: model.contextWindow,
    costKnown,
    blendedCost: costKnown ? blendedCost(model) : undefined,
    compositeScore: benchmark?.compositeScore,
    tierHint: benchmark?.tierHint,
  }
}

function compareSelector(a: Candidate, b: Candidate): number {
  if (a.selector < b.selector) return -1
  if (a.selector > b.selector) return 1
  return 0
}

function descendingScoreThenSelector(a: Candidate, b: Candidate): number {
  return (b.compositeScore ?? -1) - (a.compositeScore ?? -1) || compareSelector(a, b)
}

function eligibleCandidates(catalog: readonly AvailableSessionModel[], config?: FusionConfig): Candidate[] {
  const extraCandidates = new Set((config?.extraCandidateModels ?? []).map((selector) => selector.trim()))
  return catalog
    .filter((model) => isCandidateModel(model, extraCandidates))
    .map(enrich)
    .sort(compareSelector)
}

function failure(
  models: FusionPreview['models'],
  distinctCanonicalCount: number,
  error: string,
): FusionPreview {
  return {
    eligible: false,
    distinctCanonicalCount,
    models,
    resolvedSelection: null,
    rationale: null,
    error,
  }
}

function resolveChoice(raw: string | undefined): Choice {
  const value = raw?.trim()
  if (!value || value.toLowerCase() === 'auto') return { auto: true }
  return { auto: false, selector: value }
}

function roleChoice(
  role: 'planner' | 'worker',
  choices: FusionChoices | undefined,
  config: FusionConfig | undefined,
): Choice {
  const configured = role === 'planner' ? config?.defaultPlanner : config?.defaultWorker
  return resolveChoice(choices?.[role] ?? configured)
}

function findManual(candidates: readonly Candidate[], choice: Choice, role: 'planner' | 'worker') {
  if (choice.auto) return { candidate: undefined, error: undefined }
  const candidate = candidates.find((model) => model.selector === choice.selector)
  return candidate
    ? { candidate, error: undefined }
    : { candidate: undefined, error: `manual_${role}_not_eligible: ${choice.selector}` }
}

function withoutCanonical(candidates: readonly Candidate[], canonicalId: string): Candidate[] {
  return candidates.filter((candidate) => candidate.canonicalId !== canonicalId)
}

function plannerOrder(a: Candidate, b: Candidate): number {
  return (
    (b.compositeScore ?? -1) - (a.compositeScore ?? -1) ||
    Number(b.reasoning) - Number(a.reasoning) ||
    Number(b.input.includes('image')) - Number(a.input.includes('image')) ||
    b.contextWindow - a.contextWindow ||
    Number(b.costKnown) - Number(a.costKnown) ||
    (a.blendedCost ?? Infinity) - (b.blendedCost ?? Infinity) ||
    compareSelector(a, b)
  )
}

function heuristicPlannerOrder(a: Candidate, b: Candidate): number {
  const costA = a.costKnown ? (a.blendedCost ?? -1) : -1
  const costB = b.costKnown ? (b.blendedCost ?? -1) : -1
  return (
    Number(b.reasoning) - Number(a.reasoning) ||
    costB - costA ||
    b.contextWindow - a.contextWindow ||
    compareSelector(a, b)
  )
}

function firstOrdered<T>(values: readonly T[], compare: (a: T, b: T) => number): T | undefined {
  let best: T | undefined
  for (const value of values) if (best === undefined || compare(value, best) < 0) best = value
  return best
}

function selectPlanner(
  candidates: readonly Candidate[],
): { candidate: Candidate; benchmarked: boolean } | undefined {
  const ranked = candidates.filter(
    (candidate) =>
      candidate.compositeScore !== undefined && candidate.contextWindow >= PLANNER_MIN_CONTEXT_WINDOW,
  )
  if (ranked.length > 0) {
    const candidate = firstOrdered(ranked, plannerOrder)
    return candidate ? { candidate, benchmarked: true } : undefined
  }
  const preferred = candidates.filter(
    (candidate) => candidate.reasoning && !LIGHTWEIGHT_NAME.test(candidate.canonicalId),
  )
  const candidate = firstOrdered(preferred.length > 0 ? preferred : candidates, heuristicPlannerOrder)
  return candidate ? { candidate, benchmarked: false } : undefined
}

function firstByTierHint(
  scored: readonly Candidate[],
  planner: Candidate,
  warnings: string[],
): Candidate | undefined {
  const plannerScore = planner.compositeScore
  if (plannerScore !== undefined) {
    const qualified = scored.filter(
      (candidate) =>
        (candidate.tierHint === 'workhorse' || candidate.tierHint === 'fast') &&
        (candidate.compositeScore ?? -1) >= plannerScore * ALPHA,
    )
    if (qualified.length > 0) return firstOrdered(qualified, descendingScoreThenSelector)
  }
  const nonFlagship = scored.filter((candidate) => candidate.tierHint !== 'flagship')
  if (nonFlagship.length > 0) return firstOrdered(nonFlagship, descendingScoreThenSelector)
  if (scored.length > 0) {
    warnings.push('pricing_unknown_tier_hint_used')
    return firstOrdered(scored, descendingScoreThenSelector)
  }
  return undefined
}

function selectHeuristicWorker(pool: readonly Candidate[]): WorkerResult | undefined {
  if (pool.length === 0) return undefined
  const priced = pool.filter((candidate) => candidate.costKnown)
  if (priced.length > 0) {
    const candidate = firstOrdered(
      priced,
      (a, b) => (a.blendedCost ?? Infinity) - (b.blendedCost ?? Infinity) || compareSelector(a, b),
    )
    return candidate ? { candidate, strategy: 'heuristic-fallback', warnings: [] } : undefined
  }
  const lightweight = pool.filter((candidate) => LIGHTWEIGHT_NAME.test(candidate.canonicalId))
  const candidate = firstOrdered(lightweight.length > 0 ? lightweight : pool, compareSelector)
  return candidate ? { candidate, strategy: 'heuristic-fallback', warnings: [] } : undefined
}

function paretoDominates(a: Candidate, b: Candidate): boolean {
  const scoreA = a.compositeScore ?? -1
  const scoreB = b.compositeScore ?? -1
  const costA = a.blendedCost ?? Infinity
  const costB = b.blendedCost ?? Infinity
  return scoreA >= scoreB && costA <= costB && (scoreA > scoreB || costA < costB)
}

function paretoFrontier(pool: readonly Candidate[]): Candidate[] {
  return pool.filter((candidate) => !pool.some((other) => paretoDominates(other, candidate)))
}

function preferNonFlagship(pool: readonly Candidate[], minScore = -Infinity): readonly Candidate[] {
  const qualified = pool.filter((candidate) => (candidate.compositeScore ?? -1) >= minScore)
  const base = qualified.length > 0 ? qualified : pool
  const nonFlagship = base.filter((candidate) => candidate.tierHint !== 'flagship')
  return nonFlagship.length > 0 ? nonFlagship : base
}

function utopiaDistance(candidate: Candidate, plannerScore: number, plannerCost: number): number {
  const capabilityGap = Math.max(0, 1 - (candidate.compositeScore ?? 0) / plannerScore)
  const costRatio = (candidate.blendedCost ?? plannerCost) / plannerCost
  return Math.hypot(capabilityGap, PARETO_COST_WEIGHT * costRatio)
}

function paretoKneeOrder(planner: Candidate): (a: Candidate, b: Candidate) => number {
  const plannerScore = planner.compositeScore ?? 1
  const plannerCost = planner.blendedCost ?? 1
  const wantsImage = planner.input.includes('image')
  return (a, b) => {
    const distanceDiff =
      utopiaDistance(a, plannerScore, plannerCost) - utopiaDistance(b, plannerScore, plannerCost)
    if (Math.abs(distanceDiff) > PARETO_TIE_EPSILON) return distanceDiff
    if (wantsImage) {
      const imageDiff = Number(b.input.includes('image')) - Number(a.input.includes('image'))
      if (imageDiff !== 0) return imageDiff
    }
    return (
      Number(b.reasoning) - Number(a.reasoning) ||
      (b.compositeScore ?? -1) - (a.compositeScore ?? -1) ||
      (a.blendedCost ?? Infinity) - (b.blendedCost ?? Infinity) ||
      compareSelector(a, b)
    )
  }
}

function selectWorker(pool: readonly Candidate[], planner: Candidate): WorkerResult | undefined {
  const scored = pool.filter((candidate) => candidate.compositeScore !== undefined)
  const pricedScored = scored.filter((candidate) => candidate.costKnown)
  const warnings: string[] = []

  const plannerScore = planner.compositeScore
  if (planner.costKnown && plannerScore !== undefined && pricedScored.length > 0) {
    const plannerCost = planner.blendedCost ?? Infinity
    const kneeOrder = paretoKneeOrder(planner)
    const qualified = pricedScored.filter(
      (candidate) =>
        (candidate.compositeScore ?? -1) >= plannerScore * ALPHA &&
        (candidate.blendedCost ?? Infinity) <= plannerCost * BETA,
    )
    if (qualified.length > 0) {
      const frontier = paretoFrontier(preferNonFlagship(qualified))
      const candidate = firstOrdered(frontier, kneeOrder)
      return candidate ? { candidate, strategy: 'benchmark-priced', warnings } : undefined
    }

    const secondPriority = pricedScored.filter(
      (candidate) => (candidate.blendedCost ?? Infinity) <= plannerCost * SECOND_PRIORITY_COST_FACTOR,
    )
    if (secondPriority.length > 0) {
      const frontier = paretoFrontier(
        preferNonFlagship(secondPriority, plannerScore * SECOND_PRIORITY_MIN_ALPHA),
      )
      const candidate = firstOrdered(frontier, kneeOrder)
      return candidate ? { candidate, strategy: 'benchmark-priced', warnings } : undefined
    }
    warnings.push('no_cheaper_qualified_worker')
  }

  if (scored.length > 0) {
    const candidate = firstByTierHint(scored, planner, warnings)
    if (candidate) return { candidate, strategy: 'benchmark-tier-hint', warnings }
  }
  const fallback = selectHeuristicWorker(pool)
  return fallback ? { ...fallback, warnings: [...warnings, ...fallback.warnings] } : undefined
}

function highestThinkingAtMost(
  levels: readonly ThinkingLevel[],
  ceiling: ThinkingLevel,
): ThinkingLevel | null {
  const maximum = THINKING_RANK[ceiling]
  let best: ThinkingLevel | null = null
  for (const level of levels) {
    if (THINKING_RANK[level] <= maximum && (best === null || THINKING_RANK[level] > THINKING_RANK[best]))
      best = level
  }
  return best
}

function isThinkingLevel(value: string): value is ThinkingLevel {
  return Object.hasOwn(THINKING_RANK, value)
}

function resolveRoleThinking(
  candidate: Candidate,
  tier: 'planner' | 'worker',
  raw: string | undefined,
): { ok: true; thinking: ThinkingLevel | null } | { ok: false; error: string } {
  const value = raw?.trim().toLowerCase()
  if (!value || value === 'auto') {
    return {
      ok: true,
      thinking: highestThinkingAtMost(candidate.supportedThinking, tier === 'planner' ? 'high' : 'medium'),
    }
  }
  if (value === 'default') return { ok: true, thinking: null }
  if (!isThinkingLevel(value)) return { ok: false, error: `invalid_${tier}_thinking: ${raw?.trim()}` }
  if (!candidate.supportedThinking.includes(value)) {
    return { ok: false, error: `unsupported_${tier}_thinking: ${value}` }
  }
  return { ok: true, thinking: value }
}

function roleTarget(candidate: Candidate, defaultThinking: ThinkingLevel | null): FusionRoleTarget {
  return {
    route: candidate.route,
    model: candidate.model,
    selector: candidate.selector,
    canonicalId: candidate.canonicalId,
    reasoning: candidate.reasoning,
    input: [...candidate.input],
    supportedThinking: [...candidate.supportedThinking],
    defaultThinking,
    ...(candidate.compositeScore === undefined ? {} : { compositeScore: candidate.compositeScore }),
    ...(candidate.blendedCost === undefined ? {} : { blendedCost: candidate.blendedCost }),
    costKnown: candidate.costKnown,
  }
}

function selection(
  planner: Candidate,
  worker: Candidate,
  plannerMode: 'auto' | 'manual',
  workerMode: 'auto' | 'manual',
  strategy: Strategy,
  warnings: readonly string[],
  plannerThinking: ThinkingLevel | null,
  workerThinking: ThinkingLevel | null,
): FusionSelection {
  return {
    schemaVersion: 1,
    snapshotId: snapshot.snapshotId,
    mode: { planner: plannerMode, worker: workerMode },
    planner: roleTarget(planner, plannerThinking),
    worker: roleTarget(worker, workerThinking),
    rationale: { strategy, warnings: [...new Set(warnings)] },
  }
}

function finalizeSelection(
  models: FusionPreview['models'],
  distinctCanonicalCount: number,
  planner: Candidate,
  worker: Candidate,
  plannerMode: 'auto' | 'manual',
  workerMode: 'auto' | 'manual',
  strategy: Strategy,
  warnings: readonly string[],
  choices: FusionChoices | undefined,
): FusionPreview {
  const plannerThinking = resolveRoleThinking(planner, 'planner', choices?.plannerThinking)
  if (!plannerThinking.ok) return failure(models, distinctCanonicalCount, plannerThinking.error)
  const workerThinking = resolveRoleThinking(worker, 'worker', choices?.workerThinking)
  if (!workerThinking.ok) return failure(models, distinctCanonicalCount, workerThinking.error)
  const resolvedSelection = selection(
    planner,
    worker,
    plannerMode,
    workerMode,
    strategy,
    warnings,
    plannerThinking.thinking,
    workerThinking.thinking,
  )
  return {
    eligible: true,
    distinctCanonicalCount,
    models,
    resolvedSelection,
    rationale: resolvedSelection.rationale,
  }
}

/**
 * Previews the fail-closed Fusion-X Planner/Worker selection without network access.
 * Catalog input is the Host's credentialed conversation catalog; this function adds the
 * Fusion-specific direct/aggregator flood gate, semantic de-duplication and deterministic
 * benchmark/cost selection branches.
 */
export function previewSelection(
  catalog: readonly AvailableSessionModel[],
  choices?: FusionChoices,
  config?: FusionConfig,
): FusionPreview {
  const candidates = eligibleCandidates(catalog, config)
  const models = candidates.map((candidate) => ({
    selector: candidate.selector,
    canonicalId: candidate.canonicalId,
  }))
  const distinctCanonicalCount = new Set(candidates.map((candidate) => candidate.canonicalId)).size
  if (distinctCanonicalCount < MIN_FUSION_MODELS) {
    return failure(
      models,
      distinctCanonicalCount,
      `Fusion requires at least ${MIN_FUSION_MODELS} distinct available models (found ${distinctCanonicalCount})`,
    )
  }

  const plannerChoice = roleChoice('planner', choices, config)
  const workerChoice = roleChoice('worker', choices, config)
  const manualPlanner = findManual(candidates, plannerChoice, 'planner')
  if (manualPlanner.error) return failure(models, distinctCanonicalCount, manualPlanner.error)
  const manualWorker = findManual(candidates, workerChoice, 'worker')
  if (manualWorker.error) return failure(models, distinctCanonicalCount, manualWorker.error)

  if (manualPlanner.candidate && manualWorker.candidate) {
    if (
      manualPlanner.candidate.selector === manualWorker.candidate.selector ||
      manualPlanner.candidate.canonicalId === manualWorker.candidate.canonicalId
    ) {
      return failure(
        models,
        distinctCanonicalCount,
        'planner_and_worker_must_be_semantically_distinct_models',
      )
    }
    return finalizeSelection(
      models,
      distinctCanonicalCount,
      manualPlanner.candidate,
      manualWorker.candidate,
      'manual',
      'manual',
      'manual',
      [],
      choices,
    )
  }

  const plannerPool = manualWorker.candidate
    ? withoutCanonical(candidates, manualWorker.candidate.canonicalId)
    : [...candidates]
  const autoPlanner = manualPlanner.candidate ? undefined : selectPlanner(plannerPool)
  const planner = manualPlanner.candidate ?? autoPlanner?.candidate
  if (!planner) {
    return failure(models, distinctCanonicalCount, 'auto_planner_unavailable_after_manual_worker_constraint')
  }

  const workerPool = withoutCanonical(candidates, planner.canonicalId)
  const workerResult = manualWorker.candidate
    ? { candidate: manualWorker.candidate, strategy: 'manual' as const, warnings: [] }
    : selectWorker(workerPool, planner)
  if (!workerResult) return failure(models, distinctCanonicalCount, 'auto_worker_unavailable')
  const worker = workerResult.candidate
  if (worker.canonicalId === planner.canonicalId) {
    return failure(models, distinctCanonicalCount, 'planner_and_worker_must_be_semantically_distinct_models')
  }

  const hasManualRole = Boolean(manualPlanner.candidate || manualWorker.candidate)
  const strategy = hasManualRole
    ? 'manual'
    : autoPlanner?.benchmarked === false
      ? 'heuristic-fallback'
      : workerResult.strategy
  return finalizeSelection(
    models,
    distinctCanonicalCount,
    planner,
    worker,
    manualPlanner.candidate ? 'manual' : 'auto',
    manualWorker.candidate ? 'manual' : 'auto',
    strategy,
    workerResult.warnings,
    choices,
  )
}
