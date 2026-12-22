import type { Event, Seq } from '@agnes/core-common/types'
import { estimateTokens } from '@agnes/extension-api'
import type {
  Billing,
  ModelRecord,
  ModelSettings,
  SessionStart,
  ThinkingLevel,
  UsageView,
} from '@agnes/protocol'
import { contextAnchorOf } from '../reduce/anchor.js'
import type { CostLedger } from '../reduce/shapes.js'
import { applyCacheHealthEvent, cacheHealthView, initialCacheHealthState } from './cache-health.js'
import { addCredits } from './credits-math.js'
import { computeSurface } from './surface.js'

/** Historical adjustment rows sometimes reused their original effect ID. Identify those rows
 * by their immutable ledger position while retaining effect-based deduplication for new writers. */
export function recordCostRow(
  row: Pick<CostLedger, 'effectId' | 'adjustment'>,
  seq: number,
  seen: Map<string, number>,
) {
  const id =
    row.adjustment && seen.get(row.effectId) === row.adjustment.of ? '@adjustment:' + seq : row.effectId
  if (seen.has(id)) return
  seen.set(id, seq)
  return id
}

export type UsageProjectionInput = {
  events: Iterable<Event>
  upto: Seq
  lane: string
  /** Further lanes whose spend counts toward the session, such as background maintenance. */
  lanes?: readonly string[]
  route: string
  model: Pick<ModelRecord, 'id' | 'contextWindow'> & Partial<Pick<ModelRecord, 'maxTokens'>>
  thinking: ThinkingLevel
  settings?: ModelSettings
  contextTokens: number
  autoCompact: boolean
  compactAt?: number
}

/** Estimates context at the same bounded cut as a UI projection, without mutable session state. */
export function contextTokensAtCut(events: Iterable<Event>, lane: string, upto: Seq): number {
  const prefix = [...events].filter((event) => event.seq <= upto)
  let last: { seq: Seq; total: number } | undefined
  for (const event of prefix) {
    if ((event.lane ?? 'main') !== lane) continue
    const start = event.type === 'session/start' ? (event.data as unknown as SessionStart) : undefined
    if (start?.parent && start.delegation?.kind === 'spawn') last = undefined
    last = contextAnchorOf(event) ?? last
  }
  let total = last?.total ?? 0
  for (const node of computeSurface(prefix, { lane })) {
    if (last && node.seq <= last.seq) continue
    const content = (node.event.data as { content?: Array<{ text?: string }> } | null)?.content ?? []
    for (const block of content) total += estimateTokens(block.text ?? '')
  }
  return total
}

const emptyTotals = (): UsageView['totals'] => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  reasoning: 0,
})

/** One lane's share of the session's spend: its tokens, and its credits and dollars when any row named them. */
export type UsageTotals = UsageView['totals'] & { credits?: number | string; usdMicros?: number }

export function adjustUsageTokens(
  totals: UsageView['totals'],
  adjustment: NonNullable<CostLedger['adjustment']>,
) {
  if (adjustment.tokensDelta)
    for (const key of ['input', 'output', 'cacheRead', 'cacheWrite'] as const)
      totals[key] += adjustment.tokensDelta[key]
}

/** Adds one first-seen cost row to its lane's share; an adjustment contributes the recorded differences. */
export function addLaneShare(
  byLane: Map<string, UsageTotals>,
  lane: string,
  row: Pick<CostLedger, 'tokens' | 'credits' | 'adjustment' | 'billing'>,
): void {
  const share: UsageTotals = byLane.get(lane) ?? emptyTotals()
  byLane.set(lane, share)
  if (row.adjustment) {
    adjustUsageTokens(share, row.adjustment)
    if (row.adjustment.fillsCredits) share.credits ??= 0
    if (row.adjustment.fillsBilling) share.usdMicros ??= 0
    if (share.credits !== undefined) share.credits = addCredits(share.credits, row.adjustment.delta)
    if (share.usdMicros !== undefined && row.adjustment.usdMicrosDelta !== undefined)
      share.usdMicros += row.adjustment.usdMicrosDelta
    return
  }
  if (row.credits !== undefined) share.credits = addCredits(share.credits ?? 0, row.credits)
  if (row.billing) share.usdMicros = (share.usdMicros ?? 0) + row.billing.usdMicros
  share.input += row.tokens.input
  share.output += row.tokens.output
  share.cacheRead += row.tokens.cacheRead
  share.cacheWrite += row.tokens.cacheWrite
  share.reasoning += row.tokens.reasoning ?? 0
}

/** The per-lane breakdown of a view, given only once a lane other than `lane` has spent anything. */
export function laneShares(
  byLane: ReadonlyMap<string, UsageTotals>,
  lane: string,
): Pick<UsageView, 'byLane'> {
  if (![...byLane.keys()].some((other) => other !== lane)) return {}
  return {
    byLane: Object.fromEntries(
      [...byLane].map(([name, { credits, usdMicros, ...counts }]) => [
        name,
        {
          ...counts,
          ...(credits === undefined ? {} : { credits: Math.max(0, Number(credits)) }),
          ...(usdMicros === undefined ? {} : { usdMicros: Math.max(0, usdMicros) }),
        },
      ]),
    ),
  }
}

/**
 * Projects one bounded lane without consulting a provider or mutable session state. Credits and
 * dollars remain separate dimensions: only an explicit billing record can create a dollar total.
 * The spend of `lanes` counts toward the totals too, and once one of them has spent anything the
 * view breaks the totals down by lane; the context, the model and the cache stay the main lane's.
 */
type SpendInput = Pick<UsageProjectionInput, 'events' | 'lane' | 'lanes' | 'upto'> & { forkBoundary?: Seq }
export function projectSpend(input: SpendInput): Omit<UsageView, 'context' | 'model'> {
  const counted = new Set([input.lane, ...(input.lanes ?? [])])
  const byLane = new Map<string, UsageTotals>()
  const totals = emptyTotals()
  const seen = new Map<string, number>()
  let usdMicros = 0
  let credits: number | string = 0
  let hasCredits = false
  let missingCredits = 0
  let creditsGateway = true
  let hasBilling = false
  let reasoningComplete = true
  let missingBilling = 0
  let allGateway = true
  let allSubscription = true
  let forkBoundary = input.forkBoundary
  let cacheHealth = initialCacheHealthState()

  for (const event of input.events) {
    if (event.seq > input.upto) continue
    cacheHealth = applyCacheHealthEvent(cacheHealth, event, input.lane)
    if (event.type === 'session/start' && (event.data as { parent?: { boundarySeq?: Seq } } | null)?.parent) {
      forkBoundary = (event.data as { parent: { boundarySeq: Seq } }).parent.boundarySeq
      Object.assign(totals, emptyTotals())
      byLane.clear()
      seen.clear()
      usdMicros = 0
      credits = 0
      hasCredits = false
      missingCredits = 0
      creditsGateway = true
      hasBilling = false
      reasoningComplete = true
      missingBilling = 0
      allGateway = true
      allSubscription = true
      continue
    }
    const lane = event.lane ?? 'main'
    if (!counted.has(lane)) continue
    if (event.type !== 'cost/ledger') continue
    const row = event.data as CostLedger
    if (recordCostRow(row, event.seq, seen) === undefined) continue
    if (!row.adjustment || forkBoundary === undefined || row.adjustment.of > forkBoundary)
      addLaneShare(byLane, lane, row)
    if (row.adjustment) {
      if (forkBoundary !== undefined && row.adjustment.of <= forkBoundary) continue
      adjustUsageTokens(totals, row.adjustment)
      if (row.adjustment.fillsCredits) {
        hasCredits = true
        missingCredits--
        creditsGateway &&= row.creditSource === 'gateway'
      }
      if (row.adjustment.fillsBilling) {
        hasBilling = true
        missingBilling--
        allGateway &&= row.billing?.source === 'gateway'
        allSubscription &&= row.billing?.subscription === true
      }
      if (hasCredits) credits = addCredits(credits, row.adjustment.delta)
      if (hasBilling && row.adjustment.usdMicrosDelta !== undefined)
        usdMicros += row.adjustment.usdMicrosDelta
      continue
    }
    if (row.credits !== undefined) {
      hasCredits = true
      credits = addCredits(credits, row.credits)
      creditsGateway &&= row.creditSource === 'gateway'
    } else missingCredits++
    totals.input += row.tokens.input
    totals.output += row.tokens.output
    totals.cacheRead += row.tokens.cacheRead
    totals.cacheWrite += row.tokens.cacheWrite
    totals.reasoning += row.tokens.reasoning ?? 0
    reasoningComplete &&= row.tokens.reasoning !== undefined
    if (row.billing) {
      hasBilling = true
      usdMicros += row.billing.usdMicros
      allGateway &&= row.billing.source === 'gateway'
      allSubscription &&= row.billing.subscription
    } else missingBilling++
  }

  const cost: Billing | undefined = hasBilling
    ? {
        usdMicros: Math.max(0, usdMicros),
        source: allGateway && missingBilling === 0 ? 'gateway' : 'estimated',
        subscription: allSubscription,
      }
    : undefined
  return {
    totals,
    ...(hasCredits
      ? {
          credits: {
            amount: Math.max(0, Number(credits)),
            source: creditsGateway && missingCredits === 0 ? ('gateway' as const) : ('estimated' as const),
            complete: missingCredits === 0,
          },
        }
      : {}),
    reasoningComplete: seen.size > 0 && reasoningComplete,
    billingComplete: hasBilling && missingBilling === 0,
    ...(cost ? { cost } : {}),
    ...(Object.keys(cacheHealthView(cacheHealth)).length > 0 ? { cache: cacheHealthView(cacheHealth) } : {}),
    ...laneShares(byLane, input.lane),
  }
}

export function projectUsage(input: UsageProjectionInput): UsageView {
  return {
    ...projectSpend(input),
    context: {
      source: 'estimated',
      tokens: input.contextTokens,
      window: input.model.contextWindow,
      autoCompact: input.autoCompact,
      ...(input.compactAt === undefined ? {} : { compactAt: input.compactAt }),
    },
    model: {
      route: input.route,
      id: input.model.id,
      thinking: input.thinking,
      ...(input.settings ? { settings: input.settings } : {}),
      ...(input.model.maxTokens ? { maxTokens: input.model.maxTokens } : {}),
    },
  }
}

export { projectTreeSpend } from './tree-spend.js'
