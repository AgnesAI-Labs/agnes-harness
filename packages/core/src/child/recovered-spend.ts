import { chargeToMicrocredits } from '@agnes/core-child-control/child/credits'
import { hasChildControl } from '@agnes/core-child-control/child/store'
import type { Seq } from '@agnes/core-common/types'
import { scanAll } from '@agnes/core-ledger/log/scan-pages'
import { budgetEffectIdError } from '@agnes/extension-api'
import type { CostLedger } from '@agnes/extension-api/seams'
import type { SessionImpl } from '../step/session.js'
import { primaryReservationPrefix } from './primary-permit.js'

/** Reconcile the committed ledger entry even if its original writer died before settling the hold. */
export async function reconcileInferenceTreeCost(s: SessionImpl, fromSeq?: Seq) {
  const storage = s.d.log.storage
  if (!hasChildControl(storage)) return
  let legacyPrefix: string | undefined
  let pending: Set<string> | undefined
  if (fromSeq === undefined) {
    // Older providers can replay from the fork boundary. Built-in stores restrict reads to held permits.
    fromSeq = (s.d.log.parent?.boundarySeq ?? 0) + 1
    if (storage.listHeldReservations) {
      const prefix = primaryReservationPrefix(s.key)
      const held = await storage.listHeldReservations(prefix)
      pending = new Set()
      let earliest = Infinity
      for (const { effectId, permitId } of held) {
        // The preflight identity is session key, last ledger sequence, and the funded effect id.
        // Legacy writers ended it with the quoted credits.
        const match = /^(\d+):[^:]+$/.exec(effectId.slice(prefix.length))
        if (!match) continue
        earliest = Math.min(earliest, Number(match[1]) + 1)
        pending.add(permitId)
      }
      if (budgetEffectIdError(s.key)) {
        // Older writers reserved under the raw key. Only trusted bindings in this session can
        // identify those permits, since their prefixes cannot be queried through the store.
        legacyPrefix = `preflight:${s.key}:`
      } else {
        if (!pending.size) return
        fromSeq = Math.max(fromSeq, earliest)
      }
    }
  }
  const scan = (type: string) =>
    scanAll((q) => s.d.log.scan(q), { type, fromSeq, toSeq: s.lastSeq, lane: s.lane })
  const bindings = await scan('x/core/inference-reservation')
  const permits = new Map(
    bindings
      .filter((row) => row.origin === 'system' && row.trust === 'trusted')
      .map((row) => {
        const { effectId, permitId } = row.data as { effectId: string; permitId: string }
        return [effectId, permitId]
      }),
  )
  if (!permits.size) return
  for (const row of await scan('cost/ledger')) {
    if (row.origin !== 'system' || row.trust !== 'trusted') continue
    const data = row.data as CostLedger
    const permitId = data.effectId && permits.get(data.effectId)
    if (!permitId || data.purpose !== 'inference') continue
    if (pending && !pending.has(permitId)) {
      if (!legacyPrefix) continue
      if (storage.peekReservation) {
        const record = await storage.peekReservation(permitId)
        if (record?.status !== 'held' || !record.effectId.startsWith(legacyPrefix)) continue
      }
    }
    await storage.settleOrigin({
      permitId,
      originSessionKey: s.key,
      originCostSeq: row.seq,
      actualMicro: data.credits === undefined ? null : chargeToMicrocredits(data.credits),
      complete: data.credits !== undefined,
      creditSource: data.credits === undefined ? 'unknown' : data.creditSource,
    })
  }
}
