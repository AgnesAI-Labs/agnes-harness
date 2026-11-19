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
import { computeSurface } from './surface.js'
import { applyUsageAccounting, createUsageAccountingState, usageAccountingView } from './usage-accounting.js'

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
export type UsageTotals = UsageView['totals'] & { credits?: number; usdMicros?: number }

/** Adds one first-seen cost row to its lane's share; an adjustment moves only the credits. */
export function addLaneShare(
  byLane: Map<string, UsageTotals>,
  lane: string,
  row: Pick<CostLedger, 'tokens' | 'credits' | 'adjustment' | 'billing'>,
): void {
  const share: UsageTotals = byLane.get(lane) ?? emptyTotals()
  byLane.set(lane, share)
  if (row.adjustment) {
    if (share.credits !== undefined) share.credits += row.adjustment.delta
    if (share.usdMicros !== undefined && row.adjustment.usdMicrosDelta !== undefined)
      share.usdMicros += row.adjustment.usdMicrosDelta
    return
  }
  if (row.credits !== undefined) share.credits = (share.credits ?? 0) + row.credits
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
      [...byLane].map(([name, share]) => [
        name,
        {
          ...share,
          ...(share.credits === undefined ? {} : { credits: Math.max(0, share.credits) }),
          ...(share.usdMicros === undefined ? {} : { usdMicros: Math.max(0, share.usdMicros) }),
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
export function projectUsage(input: UsageProjectionInput): UsageView {
  const counted = new Set([input.lane, ...(input.lanes ?? [])])
  const byLane = new Map<string, UsageTotals>()
  let accounting = createUsageAccountingState()
  let cacheHealth = initialCacheHealthState()

  for (const event of input.events) {
    if (event.seq > input.upto) continue
    cacheHealth = applyCacheHealthEvent(cacheHealth, event, input.lane)
    if (event.type === 'session/start' && (event.data as { parent?: { boundarySeq?: Seq } } | null)?.parent) {
      accounting = createUsageAccountingState()
      byLane.clear()
      continue
    }
    const lane = event.lane ?? 'main'
    if (event.type !== 'cost/ledger') continue
    const row = event.data as CostLedger
    if (!row.adjustment && !counted.has(lane)) continue
    const originalLane = row.adjustment ? accounting.originals[String(row.adjustment.of)]?.lane : lane
    if (!originalLane || !applyUsageAccounting(accounting, event.seq, lane, row)) continue
    addLaneShare(byLane, originalLane, row)
  }

  return {
    ...usageAccountingView(accounting),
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
    ...(Object.keys(cacheHealthView(cacheHealth)).length > 0 ? { cache: cacheHealthView(cacheHealth) } : {}),
    ...laneShares(byLane, input.lane),
  }
}
