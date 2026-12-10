import type { ChildTaskRecord } from '@agnes/core-child-control/child/types'
import type { Event } from '@agnes/core-common/types'
import { scanAll } from '@agnes/core-ledger/log/scan-pages'
import type { ScanQuery } from '@agnes/core-ledger/log/storage'
import { projectSpend, projectTreeSpend } from '@agnes/core-ledger/project/usage'
import type { SessionImpl } from '../step/session.js'

export async function appendChildCost(
  parent: SessionImpl,
  child: SessionImpl,
  childKey: string,
  settlementRevision: number,
  complete: boolean,
) {
  return settle(
    parent,
    childKey,
    settlementRevision,
    complete,
    child.d.log.parent?.boundarySeq ?? 0,
    child.lastSeq,
    (q) => child.scan(q),
  )
}
type Acknowledgement = { childKey: string; settlementRevision: number; originLedgerSeq?: number }
export async function settlementAcknowledgements(parent: SessionImpl) {
  const result = new Map<string, Acknowledgement>()
  const canonical = new Map<string, number>()
  const details = await scanAll((q) => parent.scan(q), {
    type: ['subagent/cost', 'x/core/subagent-cost-detail'],
    toSeq: parent.lastSeq,
  })
  for (const event of details) {
    if (event.origin !== 'system' || event.trust !== 'trusted') continue
    const data = event.data as Acknowledgement
    if (event.type === 'subagent/cost') {
      canonical.set(data.childKey, data.settlementRevision)
      continue
    }
    if (
      event.ignorable &&
      canonical.get(data.childKey) === data.settlementRevision &&
      Number.isSafeInteger(data.originLedgerSeq)
    )
      result.set(data.childKey, data)
  }
  return result
}
export async function reconcileChildCost(parent: SessionImpl, child: ChildTaskRecord, ack?: Acknowledgement) {
  const store = parent.d.log.storage
  const scan = (q: ScanQuery) => store.scan(child.childKey, q)
  const matching = ack?.settlementRevision === child.stateRevision ? ack.originLedgerSeq : undefined
  let upto = child.boundarySeq
  try {
    if (store.integrityDigestAt) {
      // Seek the physical head without deserializing any unrelated child events.
      const exists = async (seq: number) =>
        (await store.integrityDigestAt!(child.childKey, seq)) !== undefined
      upto = matching ?? child.boundarySeq
      if (!(await exists(upto + 1))) {
        if (matching !== undefined) return
      } else {
        let high = upto + 2
        while (await exists(high)) {
          upto = high
          high = Math.min(Number.MAX_SAFE_INTEGER, high * 2)
          if (high === upto) break
        }
        while (high - upto > 1) {
          const mid = upto + Math.floor((high - upto) / 2)
          if (await exists(mid)) upto = mid
          else high = mid
        }
        if (await exists(upto + 1)) upto++
      }
    } else {
      const [latest] = await scan({
        type: accountingTypes,
        order: 'desc',
        limit: 1,
        fromSeq: child.boundarySeq + 1,
      })
      upto = latest?.seq ?? child.boundarySeq
      if (matching === upto) return
    }
  } catch (error) {
    await settle(
      parent,
      child.childKey,
      child.stateRevision,
      false,
      child.boundarySeq,
      child.boundarySeq,
      async () => {
        throw error
      },
    )
    return
  }
  return settle(
    parent,
    child.childKey,
    child.stateRevision,
    child.state === 'completed',
    child.boundarySeq,
    upto,
    scan,
  )
}
const accountingTypes = ['cost/ledger', 'subagent/cost', 'x/core/subagent-cost-detail']
function budgetCredits(events: Event[], upto: number, forkBoundarySeq: number) {
  const budget = events.filter((e) => e.lane !== 'refinement')
  return projectSpend({
    events: budget,
    upto,
    forkBoundary: forkBoundarySeq,
    lane: 'main',
    lanes: [...new Set(budget.map((e) => e.lane ?? 'main'))],
  }).credits
}
export async function childNoticeCredits(child: SessionImpl) {
  const fork = child.d.log.parent?.boundarySeq ?? 0
  const rows = await scanAll((q) => child.scan(q), {
    type: 'cost/ledger',
    fromSeq: fork + 1,
    toSeq: child.lastSeq,
  }).catch(() => undefined)
  const credits = rows && budgetCredits(rows, child.lastSeq, fork)
  return credits?.complete ? { credits: credits.amount } : {}
}
async function settle(
  parent: SessionImpl,
  childKey: string,
  settlementRevision: number,
  complete: boolean,
  forkBoundarySeq: number,
  upto: number,
  scan: (q: ScanQuery) => Promise<Event[]>,
) {
  const identity = { childKey, originSessionKey: childKey, settlementRevision }
  const query = {
    fromSeq: forkBoundarySeq + 1,
    toSeq: upto,
    type: accountingTypes,
  }
  const events = await scanAll(scan, query).catch(() => undefined)
  const spend = events && projectTreeSpend(events, upto, forkBoundarySeq)
  const credits = events && budgetCredits(events, upto, forkBoundarySeq)
  const originCostSeq = events?.at(-1)?.seq ?? forkBoundarySeq
  await parent.locked(async () => {
    const previous = await scanAll((q) => parent.scan(q), {
      type: ['subagent/cost', 'x/core/subagent-cost-detail'],
      toSeq: parent.lastSeq,
    })
    const same = previous.filter((row) => {
      const data = row.data as typeof identity
      return (
        row.origin === 'system' &&
        row.trust === 'trusted' &&
        data.childKey === childKey &&
        data.settlementRevision === settlementRevision
      )
    })
    if (
      same.some((row) => row.type === 'subagent/cost') &&
      (same.some(
        (row) =>
          row.type === 'x/core/subagent-cost-detail' &&
          (row.data as { originLedgerSeq?: number }).originLedgerSeq === upto,
      ) ||
        !spend)
    )
      return
    await parent.d.log.append([
      parent.ev('subagent/cost', {
        ...identity,
        originCostSeq: Math.max(1, originCostSeq),
        complete: complete && !!credits?.complete,
        ...(credits
          ? { credits: credits.amount, creditSource: credits.source }
          : { creditSource: 'unknown' }),
      }),
      ...(spend
        ? [
            parent.ev(
              'x/core/subagent-cost-detail',
              {
                ...identity,
                forkBoundarySeq,
                originCostSeq,
                originLedgerSeq: upto,
                tokens: spend.totals,
                treeTokens: spend.treeTotals,
                ...(spend.cost ? { billing: spend.cost } : {}),
                billingComplete: complete && spend.billingComplete,
                ...(spend.treeCost ? { treeBilling: spend.treeCost } : {}),
                treeBillingComplete: complete && spend.treeBillingComplete,
              },
              { ignorable: true },
            ),
          ]
        : []),
    ])
  })
  return { detailed: !!spend, credits: credits?.complete ? credits.amount : undefined }
}
