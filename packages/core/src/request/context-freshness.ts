import type { ResultStamp } from '@agnes/core-common/context-pipeline'
import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import { validateAgainst } from '@agnes/protocol'
import { ResultPolicy } from '@agnes/protocol/gen/context-pipeline'
import type { ContextHistory } from './context-history.js'

const prefix = '[live context result freshness]\n'

/** Project the approved C3 receipt companion. Source keys and versions remain private.
 * A fresh historical snapshot alone cannot establish the current state of a volatile resource. */
export function observationFreshness(history: ContextHistory, visible: readonly number[], now: number) {
  const selected = new Set(visible)
  const receipts = new Map<string, number>()
  const stale = new Map<number, string>()
  let sourceSeq = 0
  for (const { event, origin } of history.rows.values()) {
    if (event.type === 'tool/result' && selected.has(event.seq) && event.origin.startsWith('tool:'))
      receipts.set(canonicalJson([origin.incarnation, event.id]), event.seq)
    if (event.type !== 'x/core/tool-retention' || event.origin !== 'system' || event.trust !== 'trusted')
      continue
    const data = event.data as { sourceEventId?: string; stamp?: ResultStamp }
    const receipt = receipts.get(canonicalJson([origin.incarnation, data.sourceEventId]))
    const stamp = data.stamp
    if (!receipt || !stamp || !validateAgainst(ResultPolicy, stamp.policy).ok) continue
    const observed = Date.parse(stamp.observedAt)
    const age = stamp.policy.maxAgeMs
    if (
      stamp.policy.volatility !== 'volatile' &&
      (age === undefined || (Number.isFinite(observed) && now >= observed && now - observed < age))
    )
      continue
    stale.set(
      receipt,
      sha256Hex(canonicalJson([event.id, stamp.sourceKey, stamp.sourceVersion, stamp.observedAt])),
    )
    sourceSeq = Math.max(sourceSeq, event.seq)
  }
  const revision = sha256Hex(canonicalJson([...stale]))
  const sample = [...stale.keys()].slice(-16).join(', ')
  const text = stale.size
    ? `${stale.size} historical tool observations require a current source check. Recent receipt rows: ${sample}. Revision ${revision}.`
    : ''
  return {
    note: { prefix, text, dedup: { kind: 'latest' as const } },
    surface: { id: 'core:result-freshness', sourceSeq, revision },
  }
}
