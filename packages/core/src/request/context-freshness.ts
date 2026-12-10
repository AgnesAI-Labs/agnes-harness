import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import {
  hasAuthenticToolPolicyHash,
  hasTrustedToolCallProvenance,
  type PersistedToolPolicyFields,
} from '../registry/tool-policy.js'
import type { SessionImpl } from '../step/session.js'
import type { ContextHistory, PhysicalRow } from './context-history.js'

const prefix = '[live context result freshness]\n'

export function receiptFreshness(s: SessionImpl, rows: ReadonlyMap<number, PhysicalRow>) {
  const now = s.d.clock()
  const freshReceipts = new Set<number>()
  const hints = new Map<number, { text: string; refreshTool?: string }>()
  const calls = new Map<
    number,
    { id: string; seq: number; name: string; safe: boolean; fingerprint?: string }
  >()
  const activeTurn = s.op()?.meta.turn
  let turnStart: number | undefined
  let lastMutation = 0
  for (const { event } of rows.values()) {
    if (
      event.type === 'turn/start' &&
      event.trust === 'trusted' &&
      event.origin === 'system' &&
      activeTurn !== undefined &&
      (event.data as { turn: number }).turn === activeTurn
    )
      turnStart = event.seq
    if (!hasTrustedToolCallProvenance(event)) continue
    const d = event.data as PersistedToolPolicyFields & { toolUseId: string; name: string }
    const safe =
      hasAuthenticToolPolicyHash(d) && !!d.resolvedPolicy?.isReadOnly && !d.resolvedPolicy.isDestructive
    calls.set(event.seq, {
      id: d.toolUseId,
      seq: event.seq,
      name: d.name,
      safe,
      ...(d.definitionFingerprint ? { fingerprint: d.definitionFingerprint } : {}),
    })
    if (!safe) lastMutation = event.seq
  }
  for (const { event, origin } of rows.values()) {
    if (event.type !== 'tool/result') continue
    const record = s.d.log.contextToolRetention(origin.lane, event.id, event.seq)
    if (!record || canonicalJson(origin) !== canonicalJson(record.origin)) continue
    const { policy, observedAt } = record.stamp
    const bound = calls.get(event.sourceEventSeqs?.[0] ?? -1)
    const call = bound?.id === (event.data as { toolUseId: string }).toolUseId ? bound : undefined
    if (
      call &&
      turnStart !== undefined &&
      call.seq < event.seq &&
      call.seq >= turnStart &&
      call.seq >= lastMutation &&
      !(event.data as { isError?: boolean }).isError
    ) {
      freshReceipts.add(event.seq)
      continue
    }
    if (
      policy.volatility !== 'volatile' &&
      (policy.maxAgeMs === undefined || now - Date.parse(observedAt) < policy.maxAgeMs)
    )
      continue
    const def = call && s.turn?.snapshot.byName.get(call.name)
    const named =
      call && def && def.definitionFingerprint === call.fingerprint && policy.rereadCost !== 'unavailable'
    let advice = ''
    if (named)
      advice = call.safe
        ? ' Before answering with its current value, re-invoke ' +
          call.name +
          ' through normal tool admission.'
        : ' Before answering with its current value, re-invoke ' +
          call.name +
          ' only for an authorized read-only operation. If it would repeat a side effect, verify through a separate read tool.'
    hints.set(event.seq, {
      text: 'Earlier snapshot. The current value is unverified.' + advice,
      ...(named && call.safe ? { refreshTool: call.name } : {}),
    })
  }
  return { receiptHints: hints, freshReceipts }
}

/** Project the approved C3 receipt companion. Source keys and versions remain private.
 * A fresh historical snapshot alone cannot establish the current state of a volatile resource. */
export function observationFreshness(
  log: SessionImpl['d']['log'],
  history: ContextHistory,
  visible: readonly number[],
  now: number,
) {
  const visibleReceipts = new Set(visible)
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
  const refreshTools = new Set<string>()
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
    if (history.freshReceipts?.has(receipt)) continue
    const refreshTool = history.receiptHints?.get(receipt)?.refreshTool
    if (refreshTool && !visibleReceipts.has(receipt)) refreshTools.add(refreshTool)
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
    refreshTools.size
      ? 'Before answering with a current value from the summary, re-invoke its source tool through normal admission: ' +
        [...refreshTools].slice(-8).join(', ') +
        '.'
      : '',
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
