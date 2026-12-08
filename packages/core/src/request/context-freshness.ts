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
  const unknown = new Set<number>()
  history.check()
  // A legacy summary can itself be a source of a later replacement. Visit only its
  // committed, earlier source rows within the replaced interval and authorized view.
  for (const seq of selected) {
    const summary = history.summaries.get(seq)?.summary
    if (!summary) {
      const row = history.rows.get(seq)
      const op = row?.event.surfaceOp
      if (!row || row.event.type !== 'assistant/message' || typeof op !== 'object' || op.op !== 'replace')
        continue
      const sources = row.event.sourceEventSeqs
      if (
        !sources?.length ||
        row.event.trust !== 'trusted' ||
        !['system', 'model'].includes(row.event.origin)
      ) {
        unknown.add(seq)
        continue
      }
      for (const source of sources) {
        const dep = history.rows.get(source)?.origin
        if (
          !dep ||
          source >= seq ||
          source < op.start ||
          source > op.end ||
          !history.deps.some(
            (d) =>
              d.origin.incarnation === dep.incarnation &&
              d.origin.session === dep.session &&
              d.origin.lane === dep.lane &&
              d.requiredSeq >= source,
          )
        )
          unknown.add(seq)
        else selected.add(source)
      }
      continue
    }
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
  const revision = sha256Hex(canonicalJson([[...stale], [...unknown]]))
  const sample = [...stale.keys()].slice(-16).join(', ')
  const observations = stale.size
    ? `${stale.size} historical tool observations require a current source check. Recent receipt rows: ${sample}. Revision ${revision}.`
    : ''
  const text = [
    observations,
    unknown.size ? 'Summary freshness is unknown because exact sources could not be established.' : '',
  ]
    .filter(Boolean)
    .join(' ')
  for (const seq of unknown) sourceSeq = Math.max(sourceSeq, seq)
  return {
    note: { prefix, text, dedup: { kind: 'latest' as const } },
    surface: { id: 'core:result-freshness', sourceSeq, revision },
  }
}
