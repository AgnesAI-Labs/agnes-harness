import { hasDurableReservations } from '@agnes/core-child-control/child/store'
import { CoreError, type Event } from '@agnes/core-common/types'
import { scanPages } from '@agnes/core-ledger/log/scan-pages'
import { excludedAttempts } from '../orchestrator/context-paid-attempt.js'
import type { SessionImpl } from '../step/session.js'

type ReceiptTree = {
  effectId?: string
  permitId: string
  writerGeneration: number
  requestHash: string
  rootTaskId: string
}

export function receiptTree(attempts: Event[]) {
  return (attempts[0]?.data as { tree?: ReceiptTree } | undefined)?.tree
}

export async function boundTreeReceipt(
  s: SessionImpl,
  effectId: string,
  tree: ReceiptTree,
  intentSeq: number,
) {
  const store = s.d.log.storage
  if (!hasDurableReservations(store)) throw new CoreError('E_BUDGET', 'summary tree owner unavailable')
  const permit = await store.peekReservation(tree.permitId)
  let expected = tree.effectId ?? effectId
  if (permit && !tree.effectId && permit.effectId !== effectId && permit.effectId.startsWith('takeover-')) {
    for await (const page of scanPages((q) => s.scan(q), {
      type: 'x/core/compaction-escrow',
      lane: s.lane,
      fromSeq: intentSeq,
      toSeq: s.lastSeq,
    })) {
      const claimed = page.some((row) => {
        const d = row.data as {
          incarnation?: string
          claim?: { effectId: string; intentSeq: number }
          handle?: ReceiptTree
        }
        return (
          row.origin === 'system' &&
          row.trust === 'trusted' &&
          d.incarnation === s.d.log.contextIdentity?.incarnation &&
          d.claim?.effectId === effectId &&
          d.claim.intentSeq === intentSeq &&
          d.handle?.permitId === tree.permitId &&
          d.handle.rootTaskId === tree.rootTaskId &&
          d.handle.requestHash === tree.requestHash &&
          d.handle.writerGeneration === tree.writerGeneration &&
          d.handle.effectId === permit.effectId
        )
      })
      if (claimed) {
        expected = permit.effectId
        break
      }
    }
  }
  if (
    permit?.rootTaskId !== tree.rootTaskId ||
    permit.effectId !== expected ||
    permit.writerGeneration !== tree.writerGeneration ||
    permit.requestHash !== tree.requestHash
  )
    throw new CoreError('E_RELATION', 'unbound summary tree receipt')
  return { store, permit }
}

export function releasedUnsent(status: string, micro: number | null, rows: Event[], attempts: Event[]) {
  const excluded = excludedAttempts(rows)
  return (
    status === 'released' && micro === 0 && attempts.length > 0 && attempts.every((r) => excluded.has(r.seq))
  )
}
