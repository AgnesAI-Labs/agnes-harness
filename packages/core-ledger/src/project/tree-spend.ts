import type { Event } from '@agnes/core-common/types'
import type { Billing, UsageView } from '@agnes/protocol'
import { projectSpend } from './usage.js'

type Totals = UsageView['totals']
const tokenNames = ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning'] as const
type Detail = {
  childKey: string
  originSessionKey: string
  settlementRevision: number
  forkBoundarySeq: number
  tokens: Totals
  billing?: Billing
  billingComplete: boolean
  treeTokens: Totals
  treeBilling?: Billing
  treeBillingComplete: boolean
}

function validTokens(tokens: Totals | undefined) {
  return !!tokens && tokenNames.every((key) => Number.isSafeInteger(tokens[key]) && tokens[key] >= 0)
}

function validBilling(billing: Billing | undefined) {
  return (
    billing === undefined ||
    (billing !== null &&
      Number.isSafeInteger(billing.usdMicros) &&
      billing.usdMicros >= 0 &&
      (billing.source === 'gateway' || billing.source === 'estimated') &&
      typeof billing.subscription === 'boolean')
  )
}

function isDetail(value: unknown): value is Detail {
  const detail = value as Partial<Detail> | null
  return (
    !!detail &&
    typeof detail.childKey === 'string' &&
    typeof detail.originSessionKey === 'string' &&
    Number.isSafeInteger(detail.settlementRevision) &&
    Number.isSafeInteger(detail.forkBoundarySeq) &&
    typeof detail.billingComplete === 'boolean' &&
    typeof detail.treeBillingComplete === 'boolean' &&
    (!detail.billingComplete || !!detail.billing) &&
    (!detail.treeBillingComplete || !!detail.treeBilling) &&
    validTokens(detail.tokens) &&
    validTokens(detail.treeTokens) &&
    validBilling(detail.billing) &&
    validBilling(detail.treeBilling)
  )
}

/** Bounded internal projection. Only a detail with a matching durable settlement can contribute. */
export function projectTreeSpend(events: readonly Event[], upto: number, boundary = 0) {
  const prefix = events.filter((event) => event.seq <= upto)
  for (const event of prefix) {
    if (event.type === 'session/start') {
      const parent = (event.data as { parent?: { boundarySeq: number } }).parent
      if (parent) boundary = Math.max(boundary, parent.boundarySeq)
    }
  }
  const own = prefix.filter((row) => row.seq > boundary)
  const spend = projectSpend({
    events: own,
    forkBoundary: boundary,
    upto,
    lane: 'main',
    lanes: [...new Set(own.map((row) => row.lane ?? 'main'))],
  })
  const settlements = new Map<
    string,
    { settlementRevision: number; originSessionKey: string; complete: boolean }
  >()
  const details = new Map<string, Detail>()
  for (const event of own) {
    if (event.origin === 'system' && event.trust === 'trusted' && event.type === 'subagent/cost') {
      const row = event.data as {
        childKey: string
        originSessionKey: string
        settlementRevision: number
        complete: boolean
      }
      if (row.settlementRevision >= (settlements.get(row.childKey)?.settlementRevision ?? 0))
        settlements.set(row.childKey, row)
    }
  }
  for (const event of own) {
    if (
      event.origin !== 'system' ||
      event.trust !== 'trusted' ||
      !event.ignorable ||
      event.type !== 'x/core/subagent-cost-detail' ||
      !isDetail(event.data)
    )
      continue
    const row = event.data
    const settlement = settlements.get(row.childKey)
    if (
      settlement?.originSessionKey === row.originSessionKey &&
      settlement.settlementRevision === row.settlementRevision
    )
      details.set(row.childKey, row)
  }
  const treeTotals = { ...spend.totals }
  let treeCost = spend.cost && { ...spend.cost }
  let complete = spend.billingComplete || !own.some((row) => row.type === 'cost/ledger')
  const byChild: Record<string, Detail> = Object.create(null)
  for (const key of settlements.keys()) {
    const row = details.get(key)
    if (!row) {
      complete = false
      continue
    }
    byChild[key] = {
      childKey: row.childKey,
      originSessionKey: row.originSessionKey,
      settlementRevision: row.settlementRevision,
      forkBoundarySeq: row.forkBoundarySeq,
      tokens: row.tokens,
      treeTokens: row.treeTokens,
      billingComplete: row.billingComplete,
      treeBillingComplete: row.treeBillingComplete,
      ...(row.billing ? { billing: row.billing } : {}),
      ...(row.treeBilling ? { treeBilling: row.treeBilling } : {}),
    }
    for (const name of tokenNames) treeTotals[name] += row.treeTokens[name]
    complete &&= row.treeBillingComplete
    if (row.treeBilling) {
      const billing = row.treeBilling
      treeCost = treeCost
        ? {
            usdMicros: treeCost.usdMicros + billing.usdMicros,
            source: treeCost.source === 'gateway' && billing.source === 'gateway' ? 'gateway' : 'estimated',
            subscription: treeCost.subscription && billing.subscription,
          }
        : { ...billing }
    }
  }
  if (treeCost && !complete) treeCost.source = 'estimated'
  return { ...spend, treeTotals, treeCost, treeBillingComplete: !!treeCost && complete, byChild }
}
