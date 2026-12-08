import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import type { SessionImpl } from '../step/session.js'
import type { ContextHistory } from './context-history.js'

const prefix = '[live context result freshness]\n'

/** Project the approved C3 receipt companion. Source keys and versions remain private.
 * A fresh historical snapshot alone cannot establish the current state of a volatile resource. */
export function observationFreshness(
  log: SessionImpl['d']['log'],
  history: ContextHistory,
  visible: readonly number[],
  now: number,
) {
  const selected = new Set(visible)
  const dependencies = new Map<string, number>()
  for (const seq of visible) {
    const summary = history.summaries.get(seq)?.summary
    if (!summary) continue
    for (const block of summary.sourceBlocks) {
      if (canonicalJson(history.rows.get(block.origin.seq)?.origin) === canonicalJson(block.origin))
        selected.add(block.origin.seq)
    }
    for (const dep of [...summary.modelBlock.deps, ...summary.sourceBlocks.flatMap((b) => b.deps)]) {
      const key = canonicalJson(dep.origin)
      dependencies.set(key, Math.max(dependencies.get(key) ?? 0, dep.requiredSeq))
    }
  }
  const stale = new Map<number, string>()
  let sourceSeq = 0
  for (const { origin, event } of history.rows.values()) {
    if (event.type !== 'tool/result') continue
    const { session, incarnation, lane, seq: receipt } = origin
    if (
      !selected.has(receipt) &&
      (dependencies.get(canonicalJson({ session, incarnation, lane })) ?? 0) < receipt
    )
      continue
    const record = log.contextToolRetention(lane, event.id, receipt)
    if (
      !record ||
      canonicalJson(record.origin) !== canonicalJson(origin) ||
      receipt - record.sourceOffset > history.cut
    )
      continue
    const { stamp } = record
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
