import { sha256Hex } from '@agnes/core-common/request/hash'
import type { Event, EventInput } from '@agnes/core-common/types'
import { recordCostRow } from '@agnes/core-ledger/project/usage'
import type { CostLedger } from '@agnes/extension-api/seams'
import type { CatalogPricing } from '@agnes/protocol'
import { measuredBuckets, priceObserved, type RawUsage } from '../child/summary-pricing.js'
import { excludedAttempts } from '../orchestrator/context-paid-attempt.js'

export function costRows(rows: Event[]) {
  const seen = new Map<string, number>()
  return rows.filter((row) => {
    if (row.type !== 'cost/ledger') return false
    return recordCostRow(row.data as CostLedger, row.seq, seen) !== undefined
  })
}

export type PaidRow = { effectId: string; attemptId: string; logicalId: string; ordinal: number }

export function accounted(row: Pick<Event, 'type' | 'data'>, attempt: PaidRow) {
  const d = row.data as Partial<PaidRow> & {
    provider?: string
    account?: string
    inputTotal?: number
    output?: number
  }
  return (
    row.type === 'x/core/compaction-usage' &&
    d.effectId === attempt.effectId &&
    d.attemptId === attempt.attemptId &&
    !!d.provider &&
    !!d.account &&
    [d.inputTotal, d.output].every((n) => Number.isSafeInteger(n) && n! >= 0)
  )
}

const buckets = ['input', 'output', 'cacheRead', 'cacheWrite'] as const
const zero = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })

export function receiptCost(rows: Event[], extra: EventInput[], attempts: Event[], effectId: string) {
  const excluded = excludedAttempts(rows)
  const possible = attempts.filter((r) => !excluded.has(r.seq))
  const costs = costRows(rows)
  const original = costs.find(
    (r) => (r.data as CostLedger).effectId === effectId && !(r.data as CostLedger).adjustment,
  )
  const cost = original?.data as CostLedger | undefined
  const adjustments = costs
    .filter((r) => original && (r.data as CostLedger).adjustment?.of === original.seq)
    .map((r) => r.data as CostLedger)
  const charged =
    cost?.credits === undefined && !adjustments.some((a) => a.adjustment?.fillsCredits)
      ? null
      : adjustments.reduce((n, a) => n + a.adjustment!.delta, cost?.credits ?? 0)
  const gateway = cost?.creditSource === 'gateway' || adjustments.some((a) => a.creditSource === 'gateway')
  let measured = 0,
    dollars = 0
  const tokens = zero()
  let split = possible.length > 0
  for (const attempt of possible) {
    const id = attempt.data as PaidRow & { pricing?: CatalogPricing }
    const usage =
      extra.findLast((u) => accounted(u, id)) ?? rows.findLast((u) => u.seq > attempt.seq && accounted(u, id))
    if (!usage) {
      measured = NaN
      dollars = NaN
      split = false
      break
    }
    const raw = usage.data as RawUsage
    measured += priceObserved(id.pricing, raw)
    dollars += id.pricing ? priceObserved({ ...id.pricing, creditsPerUsd: 1 }, raw) : NaN
    const observed = measuredBuckets(raw)
    split &&= !!observed
    for (const k of buckets)
      tokens[k] += observed?.[k] ?? (k === 'input' ? raw.inputTotal : k === 'output' ? raw.output : 0)
  }
  const sync = rows.some(
    (r) => r.type === 'x/core/compaction-intent' && (r.data as PaidRow).effectId === effectId,
  )
  const micro = gateway && charged !== null ? Math.round(charged * 1e6) : measured
  const microCredits =
    (cost || sync || !possible.length) && Number.isSafeInteger(micro) && micro >= 0 ? micro : null
  const credits = microCredits === null ? null : microCredits / 1e6
  let correction: CostLedger | undefined
  const model = (possible[0]?.data as { model?: string } | undefined)?.model
  const knownUsd =
    possible.length > 0 &&
    cost?.billing?.source !== 'gateway' &&
    !adjustments.some((a) => a.billing?.source === 'gateway') &&
    Number.isSafeInteger(dollars) &&
    dollars >= 0
  const billing = knownUsd
    ? { usdMicros: dollars, subscription: false, source: 'estimated' as const }
    : cost?.billing
  if (credits !== null && !cost && sync && possible.length && model) {
    correction = {
      purpose: 'compaction',
      model,
      effectId,
      credits,
      creditSource: 'estimated',
      tokens,
      ...(billing ? { billing } : {}),
    }
  } else if (credits !== null && cost && original) {
    const previousUsd = adjustments.reduce(
      (n, a) => n + (a.adjustment?.usdMicrosDelta ?? 0),
      cost.billing?.usdMicros ?? 0,
    )
    const fillsBilling = knownUsd && !cost.billing && !adjustments.some((a) => a.adjustment?.fillsBilling)
    const usdMicrosDelta = knownUsd ? dollars - previousUsd : 0
    const tokensDelta = zero()
    if (split)
      for (const k of buckets)
        tokensDelta[k] =
          tokens[k] -
          cost.tokens[k] -
          adjustments.reduce((n, a) => n + (a.adjustment?.tokensDelta?.[k] ?? 0), 0)
    const delta = credits - (charged ?? 0)
    const changedTokens = Object.values(tokensDelta).some(Boolean)
    if (charged === null || Math.abs(delta) > 1e-12 || usdMicrosDelta || fillsBilling || changedTokens)
      correction = {
        ...cost,
        credits,
        ...(billing ? { billing } : {}),
        effectId:
          'summary-adjust-' +
          sha256Hex(
            JSON.stringify([effectId, original.seq, adjustments.length, microCredits, dollars, tokensDelta]),
          ),
        tokens: split ? tokens : cost.tokens,
        adjustment: {
          of: original.seq,
          delta,
          reason: 'Reconciled physical summary usage',
          ...(charged === null ? { fillsCredits: true } : {}),
          ...(fillsBilling ? { fillsBilling: true } : {}),
          ...(knownUsd ? { usdMicrosDelta } : {}),
          ...(changedTokens ? { tokensDelta } : {}),
        },
      }
  }
  return { original, cost, charged, credits, microCredits, correction }
}
